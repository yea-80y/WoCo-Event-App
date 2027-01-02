import assert from "node:assert/strict";
import test from "node:test";
import { pictureType } from "../src/lib/url/picture-type.js";

const bytes = (...parts: (string | number[])[]): Uint8Array => Buffer.concat([...parts.map((p) => (typeof p === "string" ? Buffer.from(p, "latin1") : Buffer.from(p))), Buffer.alloc(16)]);

test("the five kinds a browser draws, by their first bytes", () => {
  assert.equal(pictureType(bytes([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
  assert.equal(pictureType(bytes([0x89], "PNG\r\n")), "image/png");
  assert.equal(pictureType(bytes("GIF89a")), "image/gif");
  assert.equal(pictureType(bytes("RIFF", [1, 2, 3, 4], "WEBPVP8 ")), "image/webp");
  assert.equal(pictureType(bytes([0, 0, 0, 32], "ftypavif")), "image/avif");
});

test("nothing else, an SVG above all: it can hold a program", () => {
  for (const other of ["<svg xmlns=", "<!doctype html>", "RIFF1234WAVEfmt ", "%PDF-1.7", "PK\x03\x04", ""]) assert.equal(pictureType(bytes(other)), null, other);
  assert.equal(pictureType(bytes([0, 0, 0, 32], "ftypmp42")), null, "a film");
  assert.equal(pictureType(new Uint8Array(0)), null);
});
