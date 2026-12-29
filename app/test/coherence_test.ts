import { assert, assertEquals } from "../../test/assert.ts";
import { sensitive, scanFile } from "../src/sensitive.ts";
import { hostOf, modelLocation, csvRows, fileHTML } from "../src/text.ts";
import { language, catalogs, checkAppCatalogs } from "../src/i18n.ts";
import { composing } from "../src/ime.ts";
import { Preview } from "../src/preview.ts";
import { parse } from "../src/commands.ts";
import { acceptsAttachments } from "../src/files.ts";
import { apiOf } from "../src/asks.ts";

Deno.test("recovery examples and accepted spellings stay out of messages and binary uploads", async () => {
  const v = JSON.parse(await Deno.readTextFile(new URL("../../test/vectors/r6-names.json", import.meta.url)));
  assertEquals(v.recovery.length, 3);
  for (const { code } of v.recovery) {
    const compact = code.replaceAll("-", "");
    for (const sample of [code, compact, compact.toLowerCase(), code.replaceAll("-", " "), compact.slice(0, 2) + " " + compact.slice(2)]) {
      assertEquals(globalThis.ioSensitive("message: " + sample + "."), "recovery");
      assert(sensitive(sample) && !sensitive(sample).includes(sample));
    }
    const file = new Blob([new Uint8Array(5 * 1024 * 1024 - 11), code, "\0"], {type:"image/png"});
    assert(await scanFile(file));
    assert(await scanFile(new Blob(["PNGimage", code, "3data"])));
  }
  for (const spelling of v.spellings) if (spelling.takes) assert(sensitive(spelling.text));
  assert(await scanFile(new Blob(["\0io-let5.example"])));
  const encodeUtf16 = (s: string, le: boolean) => {
    const out = new Uint8Array(s.length * 2);
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      out[i * 2] = le ? c & 0xff : c >> 8;
      out[i * 2 + 1] = le ? c >> 8 : c & 0xff;
    }
    return out;
  };
  assert(await scanFile(new Blob([encodeUtf16("secret io-connect1.example", true)])));
  assert(await scanFile(new Blob([encodeUtf16("secret io-connect1.example", false)])));
  assert(await scanFile(new Blob([encodeUtf16(v.recovery[0].code, true)])));
  assert(await scanFile(new Blob([encodeUtf16(v.recovery[0].code, false)])));
  assert(sensitive("io-claude://test"));
  assert(sensitive("io-connect1.example"));
  assertEquals(sensitive("io-connect1.example", true), "");
  assertEquals(sensitive("account-123 " + "ab123456".repeat(8)), "");
  assertEquals(sensitive("This is a long text with dates from 2012 and 2025 on a slow day in a city."), "");
});

Deno.test("model labels distinguish public pins, loopback, LANs and sockets", () => {
  for (const ip of ["8.8.8.8", "172.32.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) assert(modelLocation(ip).includes("internet"));
  for (const ip of ["10.0.0.1", "192.168.1.2", "172.31.0.1", "fd00::4", "fe80::1", "::ffff:192.168.0.1"]) assert(modelLocation(ip).includes("local network"));
  assert(modelLocation("[::1]").includes("computer"));
  assertEquals(hostOf("unix://llama"), "llama");
  assertEquals(hostOf("unix://llama:/v1"), "llama");
  assertEquals(hostOf("unix:///opt/io/models/shared.sock:/v1"), "shared.sock");
  assertEquals(apiOf("unix://llama"), "unix://llama:/v1");
});

Deno.test("CSV records respect escaped quotes, embedded CRLF, source lines and inert text", () => {
  const csv = '\ufefflabel,count\r\n"Blue, green",4\r\n"one ""two""\r\nthree",<b>\r\n';
  assertEquals(csvRows(csv)?.slice(1), [
    { cells: ["Blue, green", "4"], start: 2, end: 2 },
    { cells: ['one "two"\r\nthree', "<b>"], start: 3, end: 4 },
  ]);
  assertEquals(csvRows('x,"y'), undefined);
  assertEquals(csvRows('x,"y"z'), undefined);
  const markup = fileHTML("/a.csv", csv, new Set([4]), new Map([[5, 2]]));
  assert(markup.includes('<th scope="col">label</th>') && markup.includes('class="chg"') && markup.includes("&lt;b&gt;") && markup.includes("2 lines removed here"));
  for (const path of ["a.csv", "b.md", "c.ts"]) {
    const doc = fileHTML(path, "heading\ncontent", new Set(), new Map([[1, 1], [3, 2]]));
    assert(doc.includes("1 line removed here") && doc.includes("2 lines removed here"));
  }
  assert(fileHTML("a.ts", "x\n".repeat(5500), new Set([5100])).includes("outside this preview"));
});

Deno.test("replacement previews ignore stale generations and isolate turns", () => {
  const p = new Preview();
  assertEquals(p.append(1, undefined, "old", 1), "old");
  assertEquals(p.append(1, "old", "new", 2), "new");
  assertEquals(p.append(1, "new", "stale", 1), undefined);
  assertEquals(p.append(1, "new", "reset", 2, true), "reset");
  assertEquals(p.append(2, "reset", "next", 1), "next");
});

Deno.test("attachment paths can extend tasks but never turn a command into a task", () => {
  const allowed = (text: string) => {
    const c = parse(text);
    return !c || acceptsAttachments(c.cmd.name, c.rest);
  };
  for (const text of ["/plan", "/plan off", "/goal pause", "/goal resume", "/goal clear", "/compact", "/clear", "/settings"]) {
    assert(!allowed(text), text);
  }
  for (const text of ["/goal pause the music", "/plan offer feedback", "/work/a.txt", "read this"]) assert(allowed(text), text);
});

Deno.test("every literal app translation has an entry and every catalog key appears in the app", async () => {
  const sources = [await Deno.readTextFile(new URL("../index.html", import.meta.url))];
  for (const folder of ["src", "ext"]) {
    const dir = new URL(`../${folder}/`, import.meta.url);
    for await (const file of Deno.readDir(dir)) {
      if (!file.name.endsWith(".ts") && !file.name.endsWith(".html")) continue;
      const source = await Deno.readTextFile(new URL(file.name, dir));
      sources.push(source);
      for (const match of source.matchAll(/\b(?:t|translate|label)\(("(?:[^"\\]|\\.)*")/g)) {
        const key = JSON.parse(match[1]);
        assert(Object.hasOwn(catalogs.en, key), file.name + " missing translation for " + key);
      }
    }
  }
  // Includes keys passed through variables, extension messages and translated attributes of the shell.
  const app = sources.join("\n");
  assertEquals(Object.keys(catalogs.en).filter((key) => !app.includes(key) && !app.includes(JSON.stringify(key))), []);
});

Deno.test("locale precedence, catalogs and keyboard composition", () => {
  assertEquals(language("ru", "zh", "en"), "ru");
  assertEquals(language(undefined, "zh", "ru"), "zh");
  assertEquals(language(undefined, undefined, "zh-CN"), "zh");
  assertEquals(language(null, "fr", "de-AT"), "en");
  checkAppCatalogs();
  assert(composing({ isComposing: false, keyCode: 229 }));
  assert(composing({ isComposing: true, keyCode: 13 }));
});
