import { assert, assertEquals } from "../../test/assert.ts";
import { formattedJSON, inspectJSON, jsonTree } from "../src/json_tree.ts";

Deno.test("JSON inspector keeps numbers, input order and string boundaries intact when copying", () => {
  const source = '{"9":9223372036854775807,"1":[1e+999,-0,0.0100,true,null,{},[]],"text":"\\\\\\"\\n: {}, []"}';
  const nodes = jsonTree(source)!;
  assertEquals(nodes.length, 11);
  assertEquals(nodes[1].raw, "9223372036854775807");
  assertEquals(nodes[2].path, '$["1"]');
  assertEquals(formattedJSON(nodes[2]), "[\n  1e+999,\n  -0,\n  0.0100,\n  true,\n  null,\n  {},\n  []\n]");
  assert(formattedJSON(nodes[0]).startsWith('{\n  "9": 9223372036854775807,\n  "1": ['));
  assertEquals(JSON.parse(formattedJSON(nodes[0])), JSON.parse(source));
});

Deno.test("JSON paths distinguish names, punctuation and array positions without treating any key as code", () => {
  const data = { zones: [{ "a.b": { "[]": { 'a"b': null } }, "": false, constructor: "name" }], ["__proto__"]: {} };
  const nodes = jsonTree(JSON.stringify(data))!;
  assertEquals(nodes.map((node) => node.path), [
    "$", "$.zones", "$.zones[0]", '$.zones[0]["a.b"]', '$.zones[0]["a.b"]["[]"]',
    '$.zones[0]["a.b"]["[]"]["a\\"b"]', '$.zones[0][""]', "$.zones[0].constructor", "$.__proto__",
  ]);
  assertEquals(formattedJSON(nodes[0]), JSON.stringify(data, null, 2));
  assertEquals(formattedJSON(nodes[2]), JSON.stringify(data.zones[0], null, 2));
});

Deno.test("JSON keeps Unicode scalar values and makes bidi overrides visible", () => {
  const source = '{"海":"🌊","a\u202eb":"c\u2069d"}';
  const nodes = jsonTree(source)!;
  assertEquals(nodes[1].path, '$["海"]');
  assertEquals(nodes[2].path, '$["a\\u202eb"]');
  assertEquals(nodes[2].raw, '"c\\u2069d"');
  assertEquals(JSON.parse(formattedJSON(nodes[0])), JSON.parse(source));
  for (const scalar of ["null", "false", "-0", '"\\ud83c\\udf0a"']) {
    assertEquals(formattedJSON(jsonTree(scalar)![0]), scalar);
  }
});

Deno.test("JSON keeps ambiguous, incomplete or costly input in the original viewer", () => {
  for (const invalid of [
    "", "[1,]", "1 2", "1e", '{"x":1,"x":2}', '{"x":1,"\\u0078":2}', '{"\\ud800":null}', '"\\udfff"',
    "[".repeat(25) + "0" + "]".repeat(25), " ".repeat(256 * 1024) + "1",
    JSON.stringify({ ["x".repeat(513)]: 0 }), JSON.stringify(Array(512).fill(1)),
  ]) {
    assertEquals(jsonTree(invalid), undefined);
    assertEquals(inspectJSON({} as HTMLElement, invalid), false);
  }
  assertEquals(jsonTree(JSON.stringify(Array(511).fill(0)))?.length, 512);
  assertEquals(jsonTree("[".repeat(24) + "0" + "]".repeat(24))?.length, 25);
});
