import { createVoiceHandler } from './handler.ts';

Deno.serve(createVoiceHandler(Deno.env.get.bind(Deno.env), fetch));
