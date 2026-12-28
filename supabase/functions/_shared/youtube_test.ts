// Unit tests for reading YouTube's pages. No network. Run from the repo root: deno task test

import { assertEquals } from 'jsr:@std/assert@1.0.19'
import { embeddedJson } from './youtube.ts'

Deno.test('embeddedJson: the object assigned in a script, by braces outside strings; null when absent or broken', () => {
  assertEquals(embeddedJson('<script>var a = {"s":"} {","n":{"m":[1]}};var b = {};</script>', 'a'), { s: '} {', n: { m: [1] } })
  assertEquals(embeddedJson('<script>var b = {}</script>', 'a'), null)
  assertEquals(embeddedJson('<script>var a = {"cut":</script>', 'a'), null)
})
