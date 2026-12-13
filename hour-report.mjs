#!/usr/bin/env node
// flop-hour-report CLI: offline by-hour report of claim attempts and fee samples. Reads files only.
import { main } from "./hours.mjs";
try { process.exit(main()); } catch (e) { console.error(JSON.stringify({ ok: false, error: String((e && e.message) || e), submitted: false })); process.exit(2); }
