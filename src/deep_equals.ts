// https://stackoverflow.com/questions/25456013/javascript-deepequal-comparison
// don't reinvent the wheel
export function deep_equal(x: any, y: any): boolean {
    if (x === y) { return true;}
    // query parameters are sent as JSON, so compare values like Dates by what they serialize to
    if (typeof x?.toJSON === 'function') { x = x.toJSON(); }
    if (typeof y?.toJSON === 'function') { y = y.toJSON(); }
    if (x === y) { return true;}
    else if ((typeof x == "object" && x != null) && (typeof y == "object" && y != null)) {
        if (Array.isArray(x) !== Array.isArray(y)){ return false; }
        if (Object.keys(x).length != Object.keys(y).length){ return false; }
        for (let prop of Object.keys(x)) {
            if (Object.prototype.hasOwnProperty.call(y, prop)){
                if (!deep_equal(x[prop], y[prop])){ return false };
            } else {
                return false;
            }
        }
        return true;
    } else { return false };
}
