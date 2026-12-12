// Entry point for "Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins"
// (make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3).
//
// One program, main.ts on Node 22: a selective momentum scalper that
// paper-trades pump.fun bonding curves on a 6-hour replay. The strategy
// lives in strategy.ts; this file only wires it to the harness through
// the kit's protocol shim (vendor/makefun-bot.ts). The grader runs it as
// `node /bot/main.ts`.
//
// Paper money only: 10 SOL of paper money, no wallet, no keypair, no
// network. stdout carries replies only; diagnostics go to stderr.
// Deterministic: the same batches always produce the same replies.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';
import { withGuardrails } from './wrapper.ts';

await runBot(withGuardrails(createStrategy()));
