import { v4 as uuid } from 'uuid'
import { App, computed, Ref } from 'vue'
import { generated_collection_interface, generated_document_interface, Infer_Collection_Returntype, Infer_Query_Parameters, result } from './type_generated_collection.js'
import { deep_equal } from './deep_equals.js';
import { resolve } from 'path';


type query_operation = "get" | "query";
type query_reference = generated_collection_interface<result> | generated_document_interface<result>;
type child_generator<T extends result> = (result: T) => QuerySpec | QuerySpec[] | undefined;

/*
    The graph has four kinds of node:

    Query     --produces-->  Document    a query's results
    Query     --has------->  Generator   a generator function attached to a query
    Document  --+
                +--Link-->   Query       what one generator produced from one document
    Generator --+

    A generator can produce several queries from one document, with one Link for each.

    A Link with no document or generator is a root: a run() from outside, which keeps its query alive
    until it's unlistened. Links are also the sources that contribute generators to the query they point
    at, so a generator lives only as long as something still contributes it.

    Nothing is reference counted. After each top-level operation, _collect_garbage() marks everything
    reachable from the roots and deletes the rest, which also collects cycles. Adding to the graph never
    creates garbage, so collection is skipped unless something was removed since the last one, and
    collections triggered by fetches are batched into one per microtask.

    vitamins.query(), vitamins.document(), and generators return a QuerySpec, which describes a query but
    isn't part of the graph. Running or generating it resolves it to a Query node: a new one, or an existing
    one with the same shape.
*/

class Document {
    id: string;

    vitamins: Vitamins;
    parents: Set<Query>;
    // the links produced from this document, one per query each generator returned
    links: Map<Generator, Link[]>;
    reference: generated_collection_interface<result> | generated_document_interface<result>;
    document: result;

    constructor(vitamins: Vitamins, reference: generated_document_interface<result>, document: result) {
        this.vitamins = vitamins;
        this.parents = new Set();
        this.links = new Map();

        this.reference = reference;
        this.document = document;
        this.id = document._id;
    }
}

class Generator {
    parent_query: Query;
    generator_function: child_generator<result>;
    // the links contributing this generator to its query
    sources: Set<Link>;
    // the links this generator produced, one per query it returned for each document of its query
    links: Set<Link>;

    constructor(parent_query: Query, generator_function: child_generator<result>) {
        this.parent_query = parent_query;
        this.generator_function = generator_function;
        this.sources = new Set();
        this.links = new Set();
    }
}

class Link {
    // both unset for a root
    document?: Document;
    generator?: Generator;
    // the query this link points at
    query?: Query;
    // the generators this link contributes to its query
    contributed: Set<Generator>;

    constructor(document?: Document, generator?: Generator) {
        this.document = document;
        this.generator = generator;
        this.contributed = new Set();
    }
}

// what a query fetches. Two queries with equal shapes are the same query.
class QueryShape {
    reference: query_reference;
    collection_path: string;
    operation: query_operation;
    document_id?: string;
    query_parameters?: any;

    constructor(reference: query_reference, argument?: object) {
        this.reference = reference;
        this.collection_path = this.reference.path.join('/')

        // if the reference has a query method, then it's a collection reference and we should do query operations on it
        if((reference as generated_collection_interface<result>).query) {
            this.query_parameters = argument as any;
            this.operation = 'query';
        } else if((reference as generated_document_interface<result>).get) {// if the reference has a get method, then it's a document reference and we should do get operations on it
            this.document_id = (reference as generated_document_interface<result>).document_id;
            this.operation = 'get';
        } else {
            throw new Error(`reference is not a collection reference or a query reference. Reexamine that argument.`)
        }
    }

    equals(query: QueryShape) {
        if(this === query){ return true;}
        if(query.operation !== this.operation){ return false; }
        if(query.collection_path !== this.collection_path) { return false; }
        if(query.document_id !== this.document_id) { return false; }
        if(this.query_parameters || query.query_parameters) {
            if(!this.query_parameters || !query.query_parameters) { return false; }
            if(!deep_equal(query.query_parameters, this.query_parameters)) { return false; }
        }
        return true;
    }
}

// a description of a query and the generators to attach to it. It becomes part of the graph when it's
// run, or when a generator returns it, by resolving to a Query node.
class QuerySpec extends QueryShape {
    vitamins: Vitamins;
    // contributed to the resolved Query by the link it's resolved through
    child_generators: child_generator<result>[];

    constructor(vitamins: Vitamins, reference: query_reference, argument?: object, child_generators: child_generator<result>[] = []) {
        super(reference, argument);
        this.vitamins = vitamins;
        this.child_generators = child_generators;
    }

    async run(): Promise<{ query: Query, get_results: Query['get_results'], rerun: Query['rerun'], unlisten: () => void }> {
        let vitamins = this.vitamins;
        vitamins._debug(`running ${this.reference.collection_id}`)

        // set up a new root Link for the query
        let root_link = new Link();
        vitamins.roots.add(root_link);

        // if this query already exists, attach it to this 
        // new root link instead of doing a refetch
        let { query, fetch } = vitamins._resolve_query(this, root_link);
        if(fetch) {
            await fetch;
        } else {
            vitamins._collect_garbage();
        }

        // return context that can be used by the frontend caller
        return {
            query,
            get_results: query.get_results.bind(query),
            rerun: query.rerun.bind(query),
            unlisten: () =>{
                vitamins.unlisten_query(root_link)
            }
        };
    }
}

// a query in the graph
class Query extends QueryShape {
    id: string;
    vitamins: Vitamins;
    // this query's results
    documents: Set<Document>;
    // links pointing at this query: roots, or generators run against a document
    parents: Set<Link>;
    // the generators that run against this query's documents
    generators: Map<child_generator<result>, Generator>;
    // the permanent root keeping this query alive for documents added from outside
    external_root?: Link;
    has_run: boolean;
    run_wait?: Promise<boolean>;
    #fulfill_run_wait?: (arg: boolean) => void;

    last_result?: result;

    constructor(vitamins: Vitamins, shape: QueryShape){
        super(shape.reference, shape.query_parameters);
        this.id = uuid();
        vitamins._debug(`constructing query ${this.reference.collection_id} ${this.id}`)
        this.documents = new Set();
        this.parents = new Set();
        this.vitamins = vitamins;
        this.generators = new Map();
        this.run_wait = new Promise((resolve, reject) => {
            this.#fulfill_run_wait = resolve;
        });
        this.has_run = false;
    }

    async rerun() {
        this.vitamins._debug(`RERUNNING QUERY`)
        this.has_run = false;
        this.run_wait = new Promise((resolve, reject) => {
            this.#fulfill_run_wait = resolve;
        });
        await this._fetch();
    }

    async _fetch(){
        if(this.has_run){ return; }
        this.has_run = true;
        try {
            if(this.operation === 'get'){
                let reference = this.reference as generated_document_interface<result>;
                // TODO: how do I want to handle errors? This clearly needs to be in a try-catch.
                let result = await reference.get();
                if(result){
                    this.vitamins._update_data(reference, result._id, result, this, false);
                }
                this.vitamins._schedule_garbage_collection();
            } else if(this.operation === 'query'){
                let reference = this.reference as generated_collection_interface<result>;
                // TODO: how do I want to handle errors? This clearly needs to be in a try-catch.
                let results = await reference.query(this.query_parameters);
                for(let result of results){
                    this.vitamins._update_data(reference, result._id, result, this, false);
                }
                // collect garbage once for the whole batch, not once per document
                this.vitamins._schedule_garbage_collection();
                if(results.length > 0){ this.last_result = results[results.length - 1]; }
            }
        } catch(err){
            return Promise.reject(err);
        } finally {this.#fulfill_run_wait!(true); }
    }

    // a spec for this query, carrying the generators currently attached to it
    clone() {
        return new QuerySpec(this.vitamins, this.reference, structuredClone(this.query_parameters), Array.from(this.generators.keys()));
    }

    async next_page() {
        if(this.operation !== 'query'){ throw new Error(`can only paginate queries`); }
        if(!this.last_result){ throw new Error(`tried to paginate before the last results were loaded.`); }
        let next_query = this.clone();
        if(!next_query.query_parameters){ next_query.query_parameters = {}; }
        next_query.query_parameters.cursor = this.last_result._id;
        return await next_query.run();
    }

    async get_results<T>() {
        await this.run_wait;
        return Array.from(this.documents).map((document: Document) => {
            return this.vitamins.vue[document.reference.collection_name_plural].get(document.id);
        }) as T[];
    }

    static find_query(queries: Query[], target: QueryShape){
        for(let query of queries){
            if(query.equals(target)) { return query; }
        }
        return undefined;
    }
}

function quickprint(query: Query){
    return {
        id: query.id,
        collection: query.reference.collection_id,
        query_parameters: query.query_parameters
    }
}

export class Vitamins {
    vue: App | any;
    documents: Map<string, Document> // document id -> document
    all_queries: Map<string, Query>
    queries_by_collection: Map<string, Set<Query>>// collection id -> document[]
    debug_on: boolean;
    roots: Set<Link> // what garbage collection marks from
    _garbage_possible: boolean // set when something is removed from the graph, cleared by collection
    _garbage_collection_scheduled: boolean

    constructor(vue: App | any) {
        this.vue = vue;
        this.documents = new Map();
        this.queries_by_collection = new Map();
        this.all_queries = new Map()
        this.debug_on = false;
        this.roots = new Set();
        this._garbage_possible = false;
        this._garbage_collection_scheduled = false;
    }

    document<DOC extends generated_document_interface<result>>(document: DOC, ...generators: child_generator<Infer_Collection_Returntype<DOC>>[]): QuerySpec {
        // deduping against existing queries happens when the spec is resolved, not here
        return new QuerySpec(this, document, undefined, generators as child_generator<result>[]);
    }

    query<COL extends generated_collection_interface<result>>(collection: COL, query_parameters: Infer_Query_Parameters<COL>, ...generators: child_generator<Infer_Collection_Returntype<COL>>[]): QuerySpec {
        return new QuerySpec(this, collection, query_parameters ?? {}, generators as child_generator<result>[]);
    }

    unlisten_query(root: Link) {
        this._remove_link(root);
        this._collect_garbage();
    }

    add_document_from_external<Document extends generated_document_interface<result>>(collection: Document, data: result) {
        let shape = new QueryShape(collection);
        this._debug(`adding document from external ${shape.reference.collection_id}`)
        let self = this._find_existing_query(shape);
        if(self) {
            this._debug(`using existing query ${self.id}`);
        } else {
            self = new Query(this, shape);
            this._add_query(self);
        }
        self.has_run = true;

        // nothing outside holds this query, so give it a permanent root
        if(!self.external_root) {
            self.external_root = new Link();
            self.external_root.query = self;
            self.parents.add(self.external_root);
            this.roots.add(self.external_root);
        }
        this._update_data(self.reference, data._id, data, self);
    }

    delete_document_from_external(document_id: string) {
        let document = this.documents.get(document_id);
        if(!document) { return; }
        for(let query of document.parents) {
            query.documents.delete(document);
        }
        document.parents.clear();
        this._garbage_possible = true;
        this._collect_garbage();
    }

    // deletes anything no longer reachable right away, rather than waiting for a scheduled collection
    collect_garbage() {
        this._collect_garbage();
    }

    update_document_from_external(document_id: string, data: result) {
        return this._update_data(undefined, document_id, data);
    }

    _debug(...print: any[]) {
        if(this.debug_on){ console.log(...print); }
    }

    _find_existing_query(query: QueryShape) {
        let collection_queries = this.queries_by_collection.get(query.reference.collection_id) ?? new Set<Query>();
        let existing_query = Query.find_query(Array.from(collection_queries), query);
        return existing_query;
    }

    _add_query(query: Query) {
        this._debug(`attaching query ${query.id}`)
        // if queries_by_collection does not yet have a key for the relevant collection, create one.
        if(!this.queries_by_collection.has(query.reference.collection_id)){
            this.queries_by_collection.set(query.reference.collection_id, new Set());
        }

        // add the query to the maps and sets
        let queries = this.queries_by_collection.get(query.reference.collection_id)!;
        queries.add(query);
        this.all_queries.set(query.id, query);
    }

    _delete_query(query: Query) {
        this.queries_by_collection.get(query.reference.collection_id)?.delete(query);
        this.all_queries.delete(query.id);
    }

    _add_document(document: Document) {
        this.documents.set(document.document._id, document);
    }

    /*
        Points a link at the query a spec describes, creating it unless an existing query has the same shape,
        and makes the link contribute the spec's generators. Returns the query, and its fetch if it's new.
        rewalking holds the queries being re-walked further up the (synchronous) call stack.
    */
    _resolve_query(query_spec: QuerySpec, link: Link, loop_detector: ReadonlySet<Query> = new Set()): { query: Query, fetch?: Promise<void> } {
        // find out if the query has already been generated by some other call.
        let self = this._find_existing_query(query_spec);
        let is_new = !self;
        if(!self) {
            // if it hasn't, generate a new Query from the query spec and use it.
            self = new Query(this, query_spec);
            this._add_query(self);
        } else {
            this._debug(`resolved ${query_spec.reference.collection_id} to existing query ${self.id}`);
        }

        // ...otherwise, if we can use an existing query,...
        if(link.query !== self) {
            // cut the ties between the link and whatever query it was attached to before,
            // and--since the link's generators came from the query we just unlinked,
            // clear the list of generators contributed by the link.
            if(link.query) {
                link.query.parents.delete(link);
                this._set_generators_contributed_by_link(link, []);
                this._garbage_possible = true;
            }
            link.query = self;
            self.parents.add(link);
        }

        // set the generator contribued by the link to what is specified by the query_spec
        let added_generators = this._set_generators_contributed_by_link(link, query_spec.child_generators);

        if(is_new) {
            return { query: self, fetch: self._fetch() };
        }

        // run the new generators against the documents this query already has, since that wouldn't otherwise
        // happen. Skip if this query is already being re-walked further up the (synchronous) call stack.
        if(added_generators.length > 0 && !loop_detector.has(self)) {
            let rewalking_self = new Set(loop_detector).add(self);
            for(let document of Array.from(self.documents)) {
                for(let generator of added_generators) {
                    this._run_generator(document, generator, rewalking_self);
                }
            }
        }
        return { query: self };
    }

    /*
        Sets the generators a link contributes to the query it points at. A generator already on the query,
        from any link, is shared rather than duplicated: this is what keeps mutually-recursive generators from
        growing forever around a cycle. Generators left without any source are collected as garbage.
        Returns the generators that are new to the query.
    */
    _set_generators_contributed_by_link(link: Link, generator_functions: child_generator<result>[]) {
        let added: Generator[] = [];

        // add and remove generators as needed
        for(let generator of Array.from(link.contributed)) {
            if(generator_functions.includes(generator.generator_function)) { continue; }
            link.contributed.delete(generator);
            generator.sources.delete(link);
            this._garbage_possible = true;
        }

        // for each generator,...
        let query = link.query!;
        for(let generator_function of generator_functions) {
            // if the generator has not been added to the query,...
            let generator = query.generators.get(generator_function);
            if(!generator) {
                // ...create a new Generator and add it to the query.
                generator = new Generator(query, generator_function);
                query.generators.set(generator_function, generator);
                added.push(generator);
            }

            // link the Generator to the Link and vice versa
            generator.sources.add(link);
            link.contributed.add(generator);
        }

        return added;
    }

    // runs one generator against one document, creating, refreshing, or removing the links between them.
    // Returns the links, one per query the generator produced.
    _run_generator(document: Document, generator: Generator, rewalking: ReadonlySet<Query> = new Set()) {
        let generated = generator.generator_function(document.document);
        let child_queries = generated === undefined ? [] : Array.isArray(generated) ? generated : [generated];

        // existing links are reused in order. A reused link pointed at a different query gets
        // rewired by _resolve_query, so it doesn't matter if the generator reorders its results.
        let existing_links = document.links.get(generator) ?? [];
        let removable_links = existing_links.slice(child_queries.length);
        let reusable_links = existing_links.slice(0, child_queries.length);
        let new_links: Link[] = [];
        
        for(let link of removable_links) { this._remove_link(link); }
        // if there aren't enough links to reuse, make some more
        for(let q = existing_links.length; q < child_queries.length; q++) {
            let link = new Link(document, generator);
            generator.links.add(link);
            new_links.push(link);
        }

        let links = [...reusable_links, ...new_links];

        if(links.length > 0) {
            document.links.set(generator, links);
        }

        // child queries fetch in the background
        for(let q = 0; q < child_queries.length; q++) {
            this._resolve_query(child_queries[q], links[q], rewalking);
        }
        return links;
    }

    _remove_link(link: Link) {
        if(link.document && link.generator) {
            let siblings = link.document.links.get(link.generator)?.filter(sibling => sibling !== link) ?? [];
            if(siblings.length > 0) {
                link.document.links.set(link.generator, siblings);
            } else {
                link.document.links.delete(link.generator);
            }
        }
        link.generator?.links.delete(link);
        link.query?.parents.delete(link);
        for(let generator of link.contributed) {
            generator.sources.delete(link);
        }
        link.contributed.clear();
        this.roots.delete(link);
        this._garbage_possible = true;
    }

    // TODO: do I need to be accepting an array of documents so that I can link/unlink all of them?
    _update_data(reference: generated_collection_interface<result> | generated_document_interface<result> | undefined, document_id: string, data: result, query?: Query, collect_garbage: boolean = true) {
        // a fetch can finish after its query was collected. Its results aren't wanted, and loading them
        // would add garbage without anything having been removed, so the next collection would skip it.
        if(query && this.all_queries.get(query.id) !== query) { return; }

        // if this document doesn't already exist, create it.
        let document = this.documents.get(document_id);
        if(!document) {
            if(!reference){ return; }
            document = new Document(this, reference as generated_document_interface<result>, data);
            this._add_document(document);
        }

        this._debug(`updating data for a ${document.reference.collection_id} ${document_id}`);

        // update the data for the document
        document.document = data;

        if(query){
            query.documents.add(document);
            document.parents.add(query);
        }

        // regenerate the document's links from every generator of every query it belongs to. Generators with
        // no source are waiting to be collected, so don't run them.
        let previous_links = new Set(Array.from(document.links.values()).flat());
        let refreshed_links = new Set<Link>();
        for(let parent_query of Array.from(document.parents)) {
            for(let generator of Array.from(parent_query.generators.values())) {
                if(generator.sources.size === 0) { continue; }
                for(let link of this._run_generator(document, generator)) {
                    refreshed_links.add(link);
                }
            }
        }

        // any previous link this didn't refresh is stale: its generator is gone or no longer runs here.
        for(let link of previous_links) {
            if(!refreshed_links.has(link)) { this._remove_link(link); }
        }

        /*
            Clone the response data to prevent any funkyness if it gets changed in the frontend code,
            and then load it into Vue.
        */
        let cloned_data = structuredClone(data);

        if(!this.vue[document.reference.collection_name_plural]){
            throw new Error(`when updating ${document.reference.collection_name_plural}, found that the vue app does not have a ${document.reference.collection_name_plural} key`);
        }

        if(!(this.vue[document.reference.collection_name_plural] instanceof Map)){
            throw new Error(`when updating ${document.reference.collection_name_plural}, found that the vue app key ${document.reference.collection_name_plural} is not a map. It should be a Map<string, ${document.reference.collection_name_plural}>`);
        }

        //@ts-expect-error
        (this.vue[document.reference.collection_name_plural] as Map).set(document_id, cloned_data);

        if(collect_garbage) { this._collect_garbage(); }
    }

    // collects garbage once all the fetches finishing in the current microtask have loaded their results.
    // This still runs before whoever awaited those fetches resumes.
    _schedule_garbage_collection() {
        if(this._garbage_collection_scheduled) { return; }
        this._garbage_collection_scheduled = true;
        queueMicrotask(() => {
            this._garbage_collection_scheduled = false;
            this._collect_garbage();
        });
    }

    /*
        Marks everything reachable from the roots and deletes the rest.

        A link is reachable if it's a root, or if both its document and its generator are.
        A query is reachable if any link pointing at it is.
        A generator is reachable if its query is, and some link contributing it is.
        A document is reachable if any query it belongs to is.

        Skipped unless something was removed since the last collection, since adding never creates garbage.
    */
    _collect_garbage() {
        if(!this._garbage_possible) { return; }
        this._garbage_possible = false;

        let marked = new Set<Link | Query | Generator | Document>();
        let queue: (Link | Query | Generator | Document)[] = [];
        let mark = (node: Link | Query | Generator | Document) => {
            if(marked.has(node)) { return; }
            marked.add(node);
            queue.push(node);
        };

        this.roots.forEach(mark);
        while(queue.length > 0) {
            let node = queue.pop()!;
            if(node instanceof Link) {
                if(node.query) { mark(node.query); }
                for(let generator of node.contributed) {
                    if(marked.has(generator.parent_query)) { mark(generator); }
                }
            } else if(node instanceof Query) {
                node.documents.forEach(mark);
                for(let generator of node.generators.values()) {
                    if(Array.from(generator.sources).some(source => marked.has(source))) { mark(generator); }
                }
            } else if(node instanceof Generator) {
                for(let link of node.links) {
                    if(marked.has(link.document!)) { mark(link); }
                }
            } else {
                for(let [generator, links] of node.links) {
                    if(marked.has(generator)) { links.forEach(mark); }
                }
            }
        }

        // delete what wasn't reached, and detach it from what was
        for(let query of Array.from(this.all_queries.values())) {
            if(!marked.has(query)) {
                this._debug(`deleting unreachable query ${query.id}`);
                this._delete_query(query);
                continue;
            }
            for(let link of Array.from(query.parents)) {
                if(!marked.has(link)) { query.parents.delete(link); }
            }
            for(let [fn, generator] of Array.from(query.generators)) {
                if(!marked.has(generator)) {
                    query.generators.delete(fn);
                    continue;
                }
                for(let source of Array.from(generator.sources)) {
                    if(!marked.has(source)) { generator.sources.delete(source); }
                }
                for(let link of Array.from(generator.links)) {
                    if(!marked.has(link)) { generator.links.delete(link); }
                }
            }
            for(let document of Array.from(query.documents)) {
                if(!marked.has(document)) { query.documents.delete(document); }
            }
        }

        for(let document of Array.from(this.documents.values())) {
            if(marked.has(document)) {
                for(let query of Array.from(document.parents)) {
                    if(!marked.has(query)) { document.parents.delete(query); }
                }
                for(let [generator, links] of Array.from(document.links)) {
                    let marked_links = links.filter(link => marked.has(link));
                    if(marked_links.length > 0) {
                        document.links.set(generator, marked_links);
                    } else {
                        document.links.delete(generator);
                    }
                }
                continue;
            }

            this._debug(`deleting unreachable document ${document.id}`);
            this.documents.delete(document.id);
            if(!this.vue[document.reference.collection_name_plural]){
                throw new Error(`when updating ${document.reference.collection_name_plural}, found that the vue app does not have a ${document.reference.collection_name_plural} key`)
            };
            if(!(this.vue[document.reference.collection_name_plural] instanceof Map)){
                throw new Error(`when updating ${document.reference.collection_name_plural}, found that the vue app key ${document.reference.collection_name_plural} is not a map. It should be a Map<string, ${document.reference.collection_name_plural}>`)
            };
            this.vue[document.reference.collection_name_plural].delete(document.id);
        }
    }
}
