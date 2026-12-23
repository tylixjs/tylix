import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTemplate } from "./parseTemplate.js";

test("parses an {{#if}} block", () => {
  const nodes = parseTemplate(`{{#if isVisible}}<p>Shown</p>{{/if}}`);
  assert.equal(nodes[0].type, "If");
  assert.equal(nodes[0].children[0].tag, "p");
});

test("parses an {{#each}} block with item in items syntax", () => {
  const nodes = parseTemplate(`{{#each post in posts}}<li>{{ post.title }}</li>{{/each}}`);
  assert.equal(nodes[0].type, "Each");
  assert.equal(nodes[0].itemName, "post");
  assert.equal(nodes[0].iterable.name, "posts");
  assert.equal(nodes[0].children[0].tag, "li");
});

test("parses nested if inside each", () => {
  const nodes = parseTemplate(
    `{{#each post in posts}}{{#if post.published}}<span>{{ post.title }}</span>{{/if}}{{/each}}`
  );
  assert.equal(nodes[0].type, "Each");
  assert.equal(nodes[0].children[0].type, "If");
});

test("throws on an unclosed {{#if}} block", () => {
  assert.throws(() => parseTemplate(`{{#if x}}<p>Hi</p>`), /Unclosed block/);
});

test("a block still open at its element's closing tag is an error at the block", () => {
  const blocks = [
    ["{{#if ready}}", "x", "{{/if}}"],
    ["{{#if ready}}", "x{{#else}}y", "{{/if}}"],
    ["{{#if ready}}", "x{{#else if b}}y", "{{/if}}"],
    ["{{#each a in b}}", "x", "{{/each}}"],
    ["{{#each a in b}}", "x{{#else}}y", "{{/each}}"],
    ["{{#key id}}", "x", "{{/key}}"],
    ["{{#try}}", "x", "{{/try}}"],
    ["{{#try}}", "x{{#catch e}}y", "{{/try}}"],
    ["{{#snippet row(a)}}", "x", "{{/snippet}}"],
    ["{{#await p}}", "x", "{{/await}}"],
    ["{{#await p}}", "x{{#then v}}y", "{{/await}}"],
    ["{{#await p then v}}", "x{{#catch e}}y", "{{/await}}"],
  ];
  for (const [open, body, close] of blocks) {
    parseTemplate(`<div>${open}${body}${close}</div>`);
    assert.throws(
      () => parseTemplate(`<div>${open}${body}</div>`),
      (err) => {
        assert.equal(err.message, `Unclosed block: ${open} needs a ${close} before </div>`);
        assert.equal(err.offset, 5);
        assert.equal(err.length, open.length);
        return true;
      },
    );
    // Only for the editor, while the block is being typed.
    assert.equal(parseTemplate(`<div>${open}${body}</div>`, { openBlocks: true })[0].children.length, 1);
  }
});

test("the innermost open block is the one reported", () => {
  assert.throws(
    () => parseTemplate("<ul>{{#if a}}{{#each b in c}}<li>x</li>{{/if}}</ul>"),
    /Unexpected block tag "\{\{\/if\}\}"/,
  );
  assert.throws(
    () => parseTemplate("<ul>{{#if a}}{{#each b in c}}<li>x</li></ul>{{/each}}{{/if}}"),
    /Unclosed block: \{\{#each b in c\}\} needs a \{\{\/each\}\} before <\/ul>/,
  );
});

test("a closing tag that nothing opens is the error, not the block around it", () => {
  for (const source of ["{{#if a}}<p>x</p></div>{{/if}}", "<ul>{{#if a}}x</div>{{/if}}</ul>"]) {
    assert.throws(
      () => parseTemplate(source),
      (err) => {
        assert.match(err.message, /Unexpected closing tag <\/div> inside \{\{#if a\}\}/);
        assert.equal(err.offset, source.indexOf("</div>"));
        return true;
      },
    );
  }
});

test("throws on a malformed {{#each}} header", () => {
  assert.throws(() => parseTemplate(`{{#each posts}}<li></li>{{/each}}`), /expected "item in items"/);
});
