"""relative-links-resolve: relative Markdown links and their section anchors point at something real.

A dependency-free subset of CommonMark and GitHub rendering, chosen to refuse no valid link in
ordinary docs. If the repository already runs a renderer-aware link checker, enforce links with it
through command_rule instead and retire this rule.

Checked: inline links and images (titles, <angle> destinations, balanced parentheses, backslash
escapes), reference definitions, percent-encoded paths, queries, repository-absolute paths (/x),
and anchors in Markdown targets (GitHub heading slugs with collision suffixes, id/name attributes).
A target must be a file or folder the repository holds (tracked, or untracked and not ignored,
including excluded vendored paths) and stay inside it after resolving symlinks.

Skipped: fenced code (any length of ` or ~, also inside block quotes), indented code blocks, code
spans (also across lines of one paragraph or list item), HTML comments, URLs with a scheme, HTML links,
reference-style uses ([text][ref]; their definitions are checked), links split across lines, and
anchors into non-Markdown files (#L10). A comment opened at the start of a line and never closed is
reported. List items are measured from their content column, so fences, comments and indented code
inside them are found. Not modelled: anchors produced by HTML headings, raw HTML blocks other than
comments, and block quotes that open inside a list item (- > ...).
"""
import os
import re
from pathlib import Path
from urllib.parse import unquote

from .kit import Rule, owned_files, read, relative

MARKDOWN = frozenset(('.md', '.markdown'))
QUOTE = re.compile(r'^ {0,3}(?:> ?)+')
FENCE = re.compile(r'^ {0,3}(`{3,}|~{3,})(.*)$')
LIST_ITEM = re.compile(r'^\s*(?:[-*+]|\d+[.)])\s')
HEADING = re.compile(r'^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$')
SETEXT = re.compile(r'^ {0,3}(=+|-+)\s*$')
DEFINITION = re.compile(r'^ {0,3}\[(?:[^\]\\]|\\.)+\]:\s*(<[^>\n]*>|\S+)')
CODE_SPAN = re.compile(r'(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)', re.DOTALL)
SCHEME = re.compile(r'^[A-Za-z][A-Za-z0-9+.-]*:')
EXPLICIT_ANCHOR = re.compile(r'''<[A-Za-z][^>]*?\s(?:id|name)\s*=\s*["']([^"']+)["']''')


def _blank(match):
    return re.sub(r'[^\n]', ' ', match[0])


HEADING_LINE = re.compile(r'^ {0,3}#{1,6}(?:\s|$)')
BLOCK_START = re.compile(r'^\s*(?:[-*+]|\d+[.)])\s|^ {0,3}#{1,6}(?:\s|$)|^\s*\|')


COMMENT_BLOCK = re.compile(r'^ {0,3}<!--')
BACKTICKS = re.compile(r'`+')


def _mask_inline(text):
    """The block with code spans and HTML comments blanked, newlines kept.

    Left to right, as CommonMark reads inline content: whichever starts first wins, a backtick run
    closes only on a run of the same length, and an opener without a closer is literal text.
    """
    out, i = [], 0
    while i < len(text):
        if text[i] == '\\':
            out.append(text[i:i + 2])
            i += 2
        elif text[i] == '`':
            run = BACKTICKS.match(text, i)[0]
            closer = re.compile(rf'(?<!`){run}(?!`)').search(text, i + len(run))
            if closer:
                out.append(re.sub(r'[^\n]', ' ', text[i:closer.end()]))
                i = closer.end()
            else:
                out.append(run)
                i += len(run)
        elif text.startswith('<!--', i) and text.find('-->', i + 4) >= 0:
            stop = text.find('-->', i + 4) + 3
            out.append(re.sub(r'[^\n]', ' ', text[i:stop]))
            i = stop
        else:
            out.append(text[i])
            i += 1
    return ''.join(out)


THEMATIC_BREAK = re.compile(r' {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$')


QUOTE_MARK = re.compile(r' {0,3}> ?')


def strip_quotes(raw, limit):
    """(how many quote markers were removed, up to limit; the rest of the line)."""
    depth = 0
    while depth < limit:
        mark = QUOTE_MARK.match(raw)
        if not mark:
            break
        raw, depth = raw[mark.end():], depth + 1
    return depth, raw


def list_item(expanded):
    """The column where a list item's content starts, or None when the line is not a list item.

    One to four spaces after the marker are padding; an empty item or five or more spaces (indented
    code as the first content) put the content one column after the marker.
    """
    marker = re.match(r' {0,3}(?:[-*+]|\d{1,9}[.)])', expanded)
    if not marker or THEMATIC_BREAK.match(expanded):
        return None
    rest = expanded[marker.end():]
    if not rest.strip():
        return marker.end() + 1
    padding = len(rest) - len(rest.lstrip(' '))
    if padding == 0:
        return None
    return marker.end() + (1 if padding > 4 else padding)


def prose(text, unclosed=None):
    """(line number, line) outside code blocks and HTML comments, with code spans blanked.

    A line starting with <!-- opens an HTML comment block that ends on the line holding -->, as in
    CommonMark; the whole block is skipped and its backticks pair with nothing. Other lines are
    grouped into inline blocks: a paragraph ends at a blank line, a list item, a table row, a change
    of quote depth, a code block or a comment block, and a heading is a block of its own. Within a
    block, code spans and inline comments are masked left to right (see _mask_inline). A comment
    block still open at the end hides the rest of the text: its first line number is appended to
    `unclosed`, so the caller can report it.
    """
    paragraph = []

    def flush():
        joined = _mask_inline('\n'.join(line for _, line in paragraph))
        for (number, _), line in zip(paragraph, joined.split('\n')):
            if line.strip():
                yield number, line
        paragraph.clear()

    fence, fence_depth, block_indent, comment_from, comment_depth, depth = None, 0, 0, None, 0, 0
    previous_blank, in_indented, items = True, False, []  # items: (quote depth, content column) of open list items
    for number, raw in enumerate(text.split('\n'), 1):
        if fence or comment_from:
            # Inside a block, only the quote markers of its own containers are syntax; a further > is text.
            open_depth = fence_depth if fence else comment_depth
            inner_depth, inner = strip_quotes(raw, open_depth)
            inner_x = inner.expandtabs(4)
            inner_indent = len(inner_x) - len(inner_x.lstrip(' '))
            # The block ends with its quote, or when a line leaves the list item it was opened in.
            leaves = inner_depth < open_depth or (bool(inner.strip()) and inner_indent < block_indent)
            if not leaves:
                if fence:
                    closing = FENCE.match(inner_x[min(inner_indent, block_indent):])
                    if closing and closing[1][0] == fence[0] and len(closing[1]) >= len(fence) and not closing[2].strip():
                        fence = None
                elif '-->' in inner:
                    comment_from, previous_blank = None, False
                continue
            fence = comment_from = None
        quote = QUOTE.match(raw)
        quote_depth = quote[0].count('>') if quote else 0
        line = raw[quote.end():] if quote else raw
        expanded = line.expandtabs(4)
        indent = len(expanded) - len(expanded.lstrip(' '))
        blank = not line.strip()
        while items and items[-1][0] > quote_depth:
            items.pop()  # lists opened inside a quote end with it
        if quote:  # a quote marker left of an outer item's content ends that item (and those inside it)
            marker = len(raw) - len(raw.lstrip(' '))
            while items and items[-1][0] < quote_depth and items[-1][1] > marker:
                items.pop()
        here = [column for level, column in items if level == quote_depth]
        # The line as each open item it fits in sees it: a block may start at any of their columns.
        views = [expanded] + [expanded[column:] for column in here if indent >= column]
        starts_block = any(test(text) for text in views for test in (
            BLOCK_START.match, HEADING_LINE.match, THEMATIC_BREAK.match, FENCE.match, COMMENT_BLOCK.match))
        lazy = bool(paragraph) and not blank and not previous_blank and not starts_block and quote_depth == depth
        if not blank and not lazy:
            while items and items[-1][0] == quote_depth and indent < items[-1][1]:
                items.pop()  # leave only the items this line is outdented from
        here = [column for level, column in items if level == quote_depth]
        column = here[-1] if here else 0
        # Indented code: four columns past the enclosing list item's content, or the margin.
        was_indented = in_indented
        in_indented = (not blank and not lazy and indent >= column + 4 and (was_indented or previous_blank))
        item = None if in_indented or lazy else list_item(expanded[column:])
        if item is not None:
            items.append((quote_depth, item + column))
            content = expanded[item + column:]
        elif here and not lazy and (blank or indent >= column):
            content = expanded[column:]
        else:
            content = expanded
        if (blank or quote_depth != depth or BLOCK_START.match(line) or HEADING_LINE.match(content)
                or THEMATIC_BREAK.match(content)):
            yield from flush()
        depth = quote_depth
        if not in_indented and not lazy:
            opening = FENCE.match(content)
            if opening and not (opening[1][0] == '`' and '`' in opening[2]):
                yield from flush()
                fence, fence_depth, block_indent = opening[1], quote_depth, len(expanded) - len(content)
                previous_blank = False
                continue
            if COMMENT_BLOCK.match(content):
                yield from flush()
                if '-->' not in content[content.index('<!--') + 2:]:  # <!--> and <!---> close at once
                    comment_from, comment_depth, block_indent = number, quote_depth, len(expanded) - len(content)
                previous_blank = False
                continue
        previous_blank = blank
        if in_indented:
            continue
        if not blank:
            paragraph.append((number, line))
        if HEADING_LINE.match(content) or THEMATIC_BREAK.match(content):
            yield from flush()
            previous_blank = True  # nothing continues a heading or a break: measure the next line afresh
    yield from flush()
    if comment_from and unclosed is not None:
        unclosed.append(comment_from)


def destinations(line):
    """Each inline link or image destination in one line of prose: an unescaped [..] followed by (."""
    opens, i = [], 0
    while i < len(line):
        char = line[i]
        if char == '\\':
            i += 2
            continue
        if char == '[':
            opens.append(i)
        elif char == ']' and opens:
            opens.pop()
            if line.startswith('(', i + 1):
                destination, i = _destination(line, i + 2)
                if destination is not None:
                    yield destination
                continue
        i += 1


def _destination(line, i):
    while i < len(line) and line[i] == ' ':
        i += 1
    if line.startswith('<', i):
        end = line.find('>', i)
        return (None, i) if end < 0 else (line[i + 1:end], end + 1)
    depth, j = 0, i
    while j < len(line) and not line[j].isspace():
        if line[j] == '\\':
            j += 2
            continue
        if line[j] == '(':
            depth += 1
        elif line[j] == ')':
            if depth == 0:
                break
            depth -= 1
        j += 1
    return line[i:j], j


def slug(title):
    """GitHub's heading id: rendered text, lowercased, punctuation dropped, spaces to hyphens."""
    codes = []

    def keep(match):
        codes.append(match[2])
        return f'\0{len(codes) - 1}\0'

    text = CODE_SPAN.sub(keep, title)
    text = re.sub(r'!?\[([^\]]*)\]\([^)]*\)', r'\1', text)
    text = re.sub(r'<[^>]+>', '', text)
    text = re.sub(r'(?<![\w\\])[*_]+|[*_]+(?![\w])', '', text)
    text = re.sub(r'\0(\d+)\0', lambda m: codes[int(m[1])], text).strip().lower()
    return re.sub(r'\s', '-', re.sub(r'[^\w\- ]', '', text))


def anchors(path):
    found = set()
    raw = read(path).split('\n')
    lines = dict(prose('\n'.join(raw)))
    for number, line in lines.items():
        heading = HEADING.match(QUOTE.sub('', raw[number - 1]))
        title = heading[2] if heading else None
        if not title and number < len(raw) and SETEXT.match(raw[number]) and not LIST_ITEM.match(line):
            title = QUOTE.sub('', raw[number - 1]).strip()
        if title:
            base, candidate, n = slug(title), slug(title), 0
            while candidate in found:
                n += 1
                candidate = f'{base}-{n}'
            found.add(candidate)
        for match in EXPLICIT_ANCHOR.finditer(line):
            found.add(match[1].lower())
    return found


class Targets:
    """What a link may point at: files the repository owns, and folders holding them."""

    def __init__(self, context):
        self.root = os.path.realpath(context.root)
        self.files = {relative(context.root, path) for path in owned_files(context, honor_exclude=False)}
        self.folders = {'.'} | {os.path.dirname(rel) or '.' for rel in self.files}
        for rel in list(self.folders):
            while rel not in ('', '.'):
                rel = os.path.dirname(rel) or '.'
                self.folders.add(rel)

    def owned(self, resolved):
        real = os.path.realpath(resolved)
        if os.path.commonpath((self.root, real)) != self.root:
            return None
        rel = Path(os.path.relpath(real, self.root)).as_posix()
        return rel if rel in self.files or rel in self.folders else None


ESCAPED = re.compile(r'\\([!-/:-@\[-`{-~])')


def resolve(context, targets, source, target):
    """None when the target is fine, else the problem."""
    target = ESCAPED.sub(r'\1', target)  # CommonMark backslash escapes, e.g. guide\(v2\).md
    if not target or target.startswith('//') or SCHEME.match(target):
        return None
    target, _, fragment = target.partition('#')
    path = unquote(target.partition('?')[0])
    root = os.path.abspath(context.root)
    if path:
        base = root if path.startswith('/') else os.path.dirname(os.path.abspath(source))
        resolved = os.path.normpath(os.path.join(base, path.lstrip('/')))
        if os.path.commonpath((root, resolved)) != root:
            return f'link to {target} leaves the repository: link to a URL instead'
        if not os.path.exists(resolved):
            return f'link to {target}, which does not exist: fix or remove it'
        if targets.owned(resolved) is None:
            return f'link to {target}, which the repository does not hold (ignored, or outside it): fix or remove it'
    else:
        resolved = os.path.abspath(source)
    if fragment and Path(resolved).suffix.lower() in MARKDOWN and os.path.isfile(resolved):
        if unquote(fragment).lower() not in anchors(Path(resolved)):
            return f'link to section #{fragment}, which {target or "this file"} does not have: fix the anchor'
    return None


def broken_links(context):
    targets = Targets(context)
    for path in owned_files(context, MARKDOWN):
        unclosed = []
        for number, line in prose(read(path), unclosed):
            definition = DEFINITION.match(line)
            found = [definition[1].strip('<>')] if definition else list(destinations(line))
            for target in found:
                problem = resolve(context, targets, path, target)
                if problem:
                    yield path, number, problem
        for number in unclosed:
            yield path, number, 'HTML comment never closed: nothing after it is checked; close it with -->'


RULES = (
    Rule('relative-links-resolve', 'docs', 'relative Markdown links and anchors that point at nothing', broken_links),
)
