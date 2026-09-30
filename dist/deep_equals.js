export function deep_equal(x, y) {
    if (x === y) {
        return true;
    }
    if (typeof x?.toJSON === 'function') {
        x = x.toJSON();
    }
    if (typeof y?.toJSON === 'function') {
        y = y.toJSON();
    }
    if (x === y) {
        return true;
    }
    else if ((typeof x == "object" && x != null) && (typeof y == "object" && y != null)) {
        if (Array.isArray(x) !== Array.isArray(y)) {
            return false;
        }
        if (Object.keys(x).length != Object.keys(y).length) {
            return false;
        }
        for (let prop of Object.keys(x)) {
            if (Object.prototype.hasOwnProperty.call(y, prop)) {
                if (!deep_equal(x[prop], y[prop])) {
                    return false;
                }
                ;
            }
            else {
                return false;
            }
        }
        return true;
    }
    else {
        return false;
    }
    ;
}
//# sourceMappingURL=deep_equals.js.map