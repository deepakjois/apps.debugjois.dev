import assert from "node:assert/strict";
import { test } from "vitest";
import {
  asBlock,
  embedTarget,
  htmlMarkdown,
  markdownLink,
  planPaste,
  quoteBlock,
  type PasteInput,
} from "./pasteRules";

const plan = (text: string, options: Partial<PasteInput> = {}) =>
  planPaste({
    text,
    html: "",
    hasImages: false,
    selected: "",
    lineBefore: "",
    lineAfter: "",
    ...options,
  });
const target = (url: string) => embedTarget(new URL(url));
const video = (id: string, start = 0, vertical = false) => ({
  kind: "youtube",
  id,
  start,
  vertical,
});

test("YouTube links resolve to the video and its start time", () => {
  const id = "dQw4w9WgXcQ";
  assert.deepEqual(target(`https://www.youtube.com/watch?v=${id}&t=1m30s`), video(id, 90));
  assert.deepEqual(target(`https://youtu.be/${id}?si=abc&t=45`), video(id, 45));
  assert.deepEqual(target(`https://m.youtube.com/watch?v=${id}&t=1h2m3s`), video(id, 3723));
  assert.deepEqual(target(`https://youtube.com/shorts/${id}`), video(id, 0, true));
  assert.deepEqual(target(`https://www.youtube.com/live/${id}?feature=share`), video(id));
});

test("YouTube pages that aren't one video aren't embeds", () => {
  assert.equal(target("https://www.youtube.com/@channel"), null);
  assert.equal(target("https://www.youtube.com/watch?v=tooShort"), null);
  assert.equal(target("https://www.youtube.com/playlist?list=PL123"), null);
  assert.equal(target("https://notyoutube.com/watch?v=dQw4w9WgXcQ"), null);
});

test("X and Twitter post links resolve to the post", () => {
  assert.deepEqual(target("https://twitter.com/jack/status/20/photo/1?s=20"), {
    kind: "x",
    id: "20",
  });
  assert.deepEqual(target("https://mobile.x.com/i/web/status/123"), { kind: "x", id: "123" });
  assert.equal(target("https://x.com/jack"), null);
  assert.equal(target("https://x.com/jack/statusx/20"), null);
});

test("Instagram post and Reel links resolve to the bare permalink", () => {
  const post = (path: string) => ({
    kind: "instagram",
    permalink: `https://www.instagram.com/${path}/`,
  });
  assert.deepEqual(target("https://www.instagram.com/p/DUk0SS4k_U6/"), post("p/DUk0SS4k_U6"));
  assert.deepEqual(
    target("https://instagram.com/reel/DT0pujUjsM0?igsh=abc&img_index=2"),
    post("reel/DT0pujUjsM0"),
  );
  assert.deepEqual(
    target("https://www.instagram.com/some.user/p/DUk0SS4k_U6/"),
    post("p/DUk0SS4k_U6"),
  );
  assert.equal(target("https://www.instagram.com/some.user/"), null);
  assert.equal(target("https://www.instagram.com/p/DUk0SS4k_U6/liked_by/"), null);
  assert.equal(target("https://instagram.com.evil.example/p/DUk0SS4k_U6/"), null);
});

test("a video or post on its own line becomes ![](url), as pasted", () => {
  const url = "https://youtu.be/dQw4w9WgXcQ?t=42";
  assert.deepEqual(plan(` ${url}\n`), { kind: "block", text: `![](${url})` });
  assert.deepEqual(plan("https://x.com/jack/status/20"), {
    kind: "block",
    text: "![](https://x.com/jack/status/20)",
  });
  const reel = "https://www.instagram.com/reel/DT0pujUjsM0/?igsh=abc";
  assert.deepEqual(plan(reel), { kind: "block", text: `![](${reel})` });
  assert.deepEqual(plan(reel, { lineAfter: " is great" }), {
    kind: "inline",
    text: `[](${reel})`,
    titleUrl: reel,
  });
  // Mid-line, or over a selection, it is a link.
  assert.deepEqual(plan(url, { lineBefore: "Watch " }), {
    kind: "inline",
    text: `[](${url})`,
    titleUrl: url,
  });
  assert.deepEqual(plan(url, { selected: "this" }), { kind: "inline", text: `[this](${url})` });
});

test("a selection becomes the link text; without one the page title fills it", () => {
  assert.deepEqual(plan("https://example.com", { selected: " the docs " }), {
    kind: "inline",
    text: " [the docs](https://example.com) ",
  });
  assert.deepEqual(plan(" https://w.org/a)b\n"), {
    kind: "inline",
    text: "[](<https://w.org/a)b>)",
    titleUrl: "https://w.org/a)b",
  });
  assert.equal(plan("https://example.com", { selected: "one\n\ntwo" }), null);
});

test("link text and URLs can't break the link", () => {
  assert.equal(markdownLink("a [b", "https://x.y"), "[a \\[b](https://x.y)");
  assert.equal(markdownLink("", "https://w.org/A_(b)"), "[](https://w.org/A_(b))");
  assert.equal(markdownLink("", "https://w.org/a)b"), "[](<https://w.org/a)b>)");
  assert.equal(markdownLink("", "https://w.org/<a>"), "[](https://w.org/%3Ca%3E)");
});

test("only http and https count as links", () => {
  assert.equal(plan("javascript:alert(1)", { lineBefore: "x" }), null);
  assert.equal(plan("ftp://example.com", { lineBefore: "x" }), null);
  assert.equal(plan("https://example.com and more", { lineBefore: "x" }), null);
});

test("text pasted on an empty line is quoted, line by line, keeping its line breaks", () => {
  assert.deepEqual(plan("\n\nFirst line\n  second, indented\r\n\r\nNew paragraph\n\n"), {
    kind: "block",
    text: "> First line\\\n>   second, indented\n>\n> New paragraph",
  });
  assert.equal(plan("words", { lineBefore: "Some " }), null);
  assert.equal(plan("words", { lineAfter: " after" }), null);
  assert.equal(plan("   \n "), null);
  assert.equal(quoteBlock("> already quoted"), "> > already quoted");
  // After a quote marker already on the line, the rest of the lines join the quote.
  assert.deepEqual(plan("One\nTwo\n\nThree", { lineBefore: "> " }), {
    kind: "inline",
    text: "One\\\n> Two\n>\n> Three",
  });
  assert.deepEqual(plan("One\nTwo", { lineBefore: "  >>" }), {
    kind: "inline",
    text: "One\\\n  >> Two",
  });
  assert.equal(plan("One\nTwo", { lineBefore: "> ", lineAfter: " rest" }), null);
});

test("only lines that run on into the same paragraph get a line break", () => {
  const pasted = [
    "# Heading",
    "- item",
    "- item that",
    "wraps",
    "",
    "Ends in a break\\",
    "two spaces  ",
    "`code that",
    "wraps` here",
    "```",
    "fenced",
    "```",
    "Title",
    "---",
  ].join("\n");
  assert.equal(
    quoteBlock(pasted),
    [
      "> # Heading",
      "> - item",
      "> - item that\\",
      "> wraps",
      ">",
      "> Ends in a break\\",
      "> two spaces  ",
      "> `code that",
      "> wraps` here",
      "> ```",
      "> fenced",
      "> ```",
      "> Title",
      "> ---",
    ].join("\n"),
  );
});

test("copied HTML keeps its paragraphs, links, bold, italics, lists and quotes", () => {
  const html = [
    `<meta charset="utf-8"><p>The <a href="https://w.org/Cat_(animal)">cat</a> is <b>small</b>`,
    ` and <i>tame</i>. See <a href="#cite">[1]</a>, <a href="javascript:x()">this</a>.</p>`,
    `<p>Second   para<br>with *stars*</p>`,
    `<ul><li>one</li><li>two<ul><li>nested</li></ul></li></ul>`,
    `<ol start="3"><li><p>three</p><p>more</p></li><li>four</li></ol>`,
    `<blockquote><p>quoted</p><blockquote>deeper</blockquote></blockquote>`,
  ].join("");
  assert.deepEqual(plan("plain text", { html }), {
    kind: "block",
    text: [
      "> The [cat](https://w.org/Cat_(animal)) is **small** and *tame*. See \\[1\\], this.",
      ">",
      "> Second para\\",
      "> with \\*stars\\*",
      ">",
      "> - one",
      "> - two",
      ">   - nested",
      ">",
      "> 3. three",
      ">",
      ">    more",
      ">",
      "> 4. four",
      ">",
      "> > quoted",
      "> >",
      "> > > deeper",
    ].join("\n"),
  });
  // Mid-line it goes in as is.
  assert.deepEqual(plan("cat", { html: `<a href="https://w.org/">cat</a>`, lineBefore: "A " }), {
    kind: "inline",
    text: "[cat](https://w.org/)",
  });
});

test("copied headings, code blocks, images and tables keep only their text", () => {
  const html = [
    `<b style="font-weight:normal;" id="docs-internal-guid-1">`,
    `<h2>A <a href="https://w.org/">heading</a></h2><p>Use <code>*ptr</code> or <code>a\`b</code></p>`,
    `<pre><code>*a  b\n  c</code></pre><img src="https://w.org/x.png"><hr>`,
    `<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td><em>2</em></td></tr></table></b>`,
  ].join("");
  assert.equal(
    htmlMarkdown(html),
    "A [heading](https://w.org/)\n\nUse `*ptr` or ``a`b``\n\n\\*a  b\n  c\n\nA B\n\n1 *2*",
  );
});

test("copies whose HTML adds nothing, and links, paste their plain text", () => {
  const code = "if (x) {\n    y();\n}";
  const vscode = `<div><div><span>if</span> (x) {</div><div><span>    y();</span></div><div>}</div></div>`;
  assert.equal(htmlMarkdown(vscode), null);
  assert.equal(htmlMarkdown("<pre><code>let __x = 1;</code></pre>"), null);
  assert.equal(htmlMarkdown("<p>Run <code>npm ci</code></p>"), "Run `npm ci`");
  assert.deepEqual(plan(code, { html: vscode }), { kind: "block", text: quoteBlock(code) });
  const url = "https://x.com/jack/status/20";
  assert.deepEqual(plan(url, { html: `<a href="${url}">${url}</a>` }), {
    kind: "block",
    text: `![](${url})`,
  });
});

test("images win over a URL, but not over real text", () => {
  assert.deepEqual(plan("", { hasImages: true }), { kind: "images" });
  assert.deepEqual(plan("https://example.com/cat.png", { hasImages: true }), { kind: "images" });
  assert.equal(plan("A1\tB1", { hasImages: true, lineBefore: "x" }), null);
});

test("blocks get a blank line on each side, and no more", () => {
  assert.equal(asBlock("", "", "B"), "B\n\n");
  assert.equal(asBlock("para", "", "B"), "\n\nB\n\n");
  assert.equal(asBlock("para\n", "\nnext", "B"), "\nB\n");
  assert.equal(asBlock("para\n\n", "\n\nnext", "B"), "B");
  assert.equal(asBlock("para\n  ", "  rest", "B"), "\nB\n\n");
  assert.equal(asBlock("  ", "", "B"), "B\n\n");
});
