import { thing } from 'jsr:@std/whatever';
Deno.serve(() => new Response(String(thing)));
