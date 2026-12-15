// @ts-nocheck
/*
 * Vendored turndown-plugin-gfm 1.0.2 (lib/turndown-plugin-gfm.cjs.js, sha256 ce153dc4c15be918bf656de7a78817b4758af121a8b5d1420b6cd5479f5c2ded),
 * https://github.com/mixmark-io/turndown-plugin-gfm — MIT license, reproduced below.
 *
 * WHY VENDORED (Novada round 8, DoS class): same reason and mechanism as ./turndown.ts. The
 * plugin's table rules find a cell's column with indexOf over the row's child nodes, once per
 * cell — O(cells²) for one wide row (50,000 cells in 1 MB: seconds; the 10 MB body cap: minutes).
 * Code compiled into build/ is what every install path runs (npx consumers, the hosted vendored
 * build, CI), so the patched copy lives here.
 *
 * Changes from upstream 1.0.2, each marked "NOVADA R8" (output identical — pinned by
 * tests/utils/turndown-vendored-equivalence.test.ts against the installed plugin):
 *   1. ESM exports instead of CommonJS.
 *   2. cell(): `indexOf(...) === 0` -> `parentNode.firstChild === node` (the same test, O(1)).
 *
 * Bug fix from upstream 1.0.2, marked "NOVADA 0.9.57" (the only output change; pinned by
 * tests/utils/gfm-empty-table-0957.test.ts, and the equivalence test exempts exactly this class):
 *   3. EMPTY TABLES. The table rule and the keep rule read `node.rows[0]` unguarded, so a table
 *      with no rows (`<table></table>`, whitespace only, an empty <thead>/<tbody>) threw in
 *      isHeadingRow and failed the whole page's conversion (Amazon product pages, 2026-12-14).
 *      Every `rows[...]` read now goes through firstRow(); a table none of whose own rows holds a
 *      cell renders as a blank block (no text, no literal <table></table>).
 *
 * ---------------------------------------------------------------------------------------------
 * MIT License
 *
 * Copyright (c) 2017 Dom Christie
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
var highlightRegExp = /highlight-(?:text|source)-([a-z0-9]+)/;
function highlightedCodeBlock(turndownService) {
    turndownService.addRule('highlightedCodeBlock', {
        filter: function (node) {
            var firstChild = node.firstChild;
            return (node.nodeName === 'DIV' &&
                highlightRegExp.test(node.className) &&
                firstChild &&
                firstChild.nodeName === 'PRE');
        },
        replacement: function (content, node, options) {
            var className = node.className || '';
            var language = (className.match(highlightRegExp) || [null, ''])[1];
            return ('\n\n' + options.fence + language + '\n' +
                node.firstChild.textContent +
                '\n' + options.fence + '\n\n');
        }
    });
}
function strikethrough(turndownService) {
    turndownService.addRule('strikethrough', {
        filter: ['del', 's', 'strike'],
        replacement: function (content) {
            return '~' + content + '~';
        }
    });
}
// NOVADA R8: `var indexOf = Array.prototype.indexOf;` removed with its only use (cell, below).
var every = Array.prototype.every;
var rules = {};
rules.tableCell = {
    filter: ['th', 'td'],
    replacement: function (content, node) {
        return cell(content, node);
    }
};
rules.tableRow = {
    filter: 'tr',
    replacement: function (content, node) {
        var borderCells = '';
        var alignMap = { left: ':--', right: '--:', center: ':-:' };
        if (isHeadingRow(node)) {
            for (var i = 0; i < node.childNodes.length; i++) {
                var border = '---';
                var align = (node.childNodes[i].getAttribute('align') || '').toLowerCase();
                if (align)
                    border = alignMap[align] || border;
                borderCells += cell(border, node.childNodes[i]);
            }
        }
        return '\n' + content + (borderCells ? '\n' + borderCells : '');
    }
};
rules.table = {
    // Only convert tables with a heading row.
    // Tables with no heading row are kept using `keep` (see below).
    // NOVADA 0.9.57: was `node.nodeName === 'TABLE' && isHeadingRow(node.rows[0])`, which threw on a
    // table without rows. An empty table (firstRow() === null) is converted here too, never kept.
    filter: function (node) {
        if (node.nodeName !== 'TABLE')
            return false;
        var row = firstRow(node);
        return row === null || isHeadingRow(row);
    },
    replacement: function (content) {
        // Ensure there are no blank lines
        content = content.replace('\n\n', '\n');
        return '\n\n' + content + '\n\n';
    }
};
rules.tableSection = {
    filter: ['thead', 'tbody', 'tfoot'],
    replacement: function (content) {
        return content;
    }
};
// A tr is a heading row if:
// - the parent is a THEAD
// - or if its the first child of the TABLE or the first TBODY (possibly
//   following a blank THEAD)
// - and every cell is a TH
function isHeadingRow(tr) {
    var parentNode = tr.parentNode;
    return (parentNode.nodeName === 'THEAD' ||
        (parentNode.firstChild === tr &&
            (parentNode.nodeName === 'TABLE' || isFirstTbody(parentNode)) &&
            every.call(tr.childNodes, function (n) { return n.nodeName === 'TH'; })));
}
// NOVADA 0.9.57 (P1-B, empty-table crash): the ONE place this file reads `rows[...]`; every rule
// that needs a table's first row gets it here. Returns the table's first row (exactly upstream's
// `node.rows[0]`), or null when the table is EMPTY: none of its own rows holds a td/th (no rows at
// all, or rows holding only whitespace). The rules send an empty table to the table rule, never to
// `keep`, so it renders as a blank block, like an empty <div>: no text, no literal <table></table>
// (a caption's text, if any, is kept).
function firstRow(table) {
    return hasOwnCell(table) ? table.rows[0] : null;
}
// The table's own rows are its tr children and the tr children of its thead/tbody/tfoot (spec
// `table.rows`). They are walked directly, not through domino's `rows`/`cells`, which are
// descendant queries that include nested tables' rows and cells: calling those on every table
// would cost O(nesting depth x size). Here each node is visited only by the table that owns it
// (linear overall), and a non-empty table usually answers at its first row.
function hasOwnCell(table) {
    for (var child = table.firstChild; child; child = child.nextSibling) {
        if (child.nodeName === 'TR') {
            if (rowHasCell(child))
                return true;
        }
        else if (child.nodeName === 'THEAD' || child.nodeName === 'TBODY' || child.nodeName === 'TFOOT') {
            for (var tr = child.firstChild; tr; tr = tr.nextSibling) {
                if (tr.nodeName === 'TR' && rowHasCell(tr))
                    return true;
            }
        }
    }
    return false;
}
function rowHasCell(tr) {
    for (var node = tr.firstChild; node; node = node.nextSibling) {
        if (node.nodeName === 'TD' || node.nodeName === 'TH')
            return true;
    }
    return false;
}
function isFirstTbody(element) {
    var previousSibling = element.previousSibling;
    return (element.nodeName === 'TBODY' && (!previousSibling ||
        (previousSibling.nodeName === 'THEAD' &&
            /^\s*$/i.test(previousSibling.textContent))));
}
function cell(content, node) {
    // NOVADA R8: was `var index = indexOf.call(node.parentNode.childNodes, node); if (index === 0)`
    // — a scan of the row per cell, O(cells²) per row. A cell is always one of its parent's child
    // nodes, so "index 0" is exactly "the parent's first child" (firstChild is childNodes[0]).
    var prefix = ' ';
    if (node.parentNode.firstChild === node)
        prefix = '| ';
    return prefix + content + ' |';
}
function tables(turndownService) {
    // NOVADA 0.9.57: was `node.nodeName === 'TABLE' && !isHeadingRow(node.rows[0])` — the second
    // unguarded read (guarding only the table rule still threw here). Exactly the complement of the
    // table rule's filter: a non-empty table without a heading row.
    turndownService.keep(function (node) {
        if (node.nodeName !== 'TABLE')
            return false;
        var row = firstRow(node);
        return row !== null && !isHeadingRow(row);
    });
    for (var key in rules)
        turndownService.addRule(key, rules[key]);
}
function taskListItems(turndownService) {
    turndownService.addRule('taskListItems', {
        filter: function (node) {
            return node.type === 'checkbox' && node.parentNode.nodeName === 'LI';
        },
        replacement: function (content, node) {
            return (node.checked ? '[x]' : '[ ]') + ' ';
        }
    });
}
function gfm(turndownService) {
    turndownService.use([
        highlightedCodeBlock,
        strikethrough,
        tables,
        taskListItems
    ]);
}
export { gfm, highlightedCodeBlock, strikethrough, tables, taskListItems };
//# sourceMappingURL=turndown-plugin-gfm.js.map