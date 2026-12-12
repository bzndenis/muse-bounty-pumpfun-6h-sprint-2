// Risk guardrails wrapped around the trading strategy.
//
// The strategy decides what it wants to trade; this layer decides
// what is allowed to reach the harness. It exists because a single
// malformed reply can cost more than a bad trade: an over-cap order
// list is rejected wholesale by the shim, a duplicate order wastes
// transaction fees, and a buy that ignores the reserve cap or the
// free-cash balance fails after paying its fee. Every rule here is
// a hard cap from the hello message, re-checked at reply time
// against the live account state, so the wrapper stays correct even
// if the strategy's own bookkeeping drifts.
//
// The wrapper never invents orders and never reorders them. It can
// only drop an order, or clip a buy down to the reserve cap. When
// the strategy already respects every cap, replies pass through
// byte-identical, which keeps the run deterministic.

import type {
  Batch,
  Bot,
  BotState,
  OrderInput,
} from './vendor/makefun-bot.ts';

// Slippage limits outside this band are treated as a strategy bug:
// zero would reject almost every fill on a moving curve, and an
// unbounded limit accepts any price the latency window produces.
const MIN_SLIPPAGE_BPS = 50;
const MAX_SLIPPAGE_BPS = 5_000;

// Keep a small cash buffer untouched so a burst of failed
// transactions can never strand the bot unable to pay exit fees.
const CASH_BUFFER_LAMPORTS = 100_000_000n;

function saneSlippage(bps: number): number {
  if (!Number.isFinite(bps)) return MAX_SLIPPAGE_BPS;
  const rounded = Math.round(bps);
  if (rounded < MIN_SLIPPAGE_BPS) return MIN_SLIPPAGE_BPS;
  if (rounded > MAX_SLIPPAGE_BPS) return MAX_SLIPPAGE_BPS;
  return rounded;
}

function asLamports(amount: bigint | string | number): bigint {
  if (typeof amount === 'bigint') return amount;
  if (typeof amount === 'number') return BigInt(Math.trunc(amount));
  return BigInt(amount);
}

export function withGuardrails(inner: Bot): Bot {
  return {
    onHello(state: BotState): void | Promise<void> {
      return inner.onHello?.(state);
    },

    onDone(state: BotState, done): void | Promise<void> {
      return inner.onDone?.(state, done);
    },

    onBatch(
      state: BotState,
      batch: Batch,
    ): OrderInput[] | Promise<OrderInput[]> {
      const result = inner.onBatch(state, batch);
      if (result instanceof Promise) {
        return result.then((orders) => guard(state, orders ?? []));
      }
      return guard(state, result ?? []);
    },
  };

  function guard(state: BotState, wanted: readonly OrderInput[]): OrderInput[] {
      const accepted: OrderInput[] = [];
      const seenThisBatch = new Set<string>();
      const committed = new Set<string>(state.positions.keys());
      for (const pending of state.pending.values()) {
        if (pending.order.side === 'buy') committed.add(pending.order.mint);
      }
      let freeCash = state.freeCashLamports();
      const orderCap = state.hello.caps.max_orders_per_batch;
      const positionCap = state.hello.caps.max_open_positions;

      for (const order of wanted) {
        if (accepted.length >= orderCap) break;
        const key = `${order.side}:${order.mint}`;
        if (seenThisBatch.has(key)) continue;

        if (order.side === 'sell') {
          const holding = state.positions.get(order.mint);
          if (holding === undefined || holding.token_amount <= 0n) continue;
          const tokens = asLamports(order.token_amount);
          if (tokens <= 0n) continue;
          accepted.push({
            side: 'sell',
            mint: order.mint,
            token_amount:
              tokens > holding.token_amount ? holding.token_amount : tokens,
            max_slippage_bps: saneSlippage(order.max_slippage_bps),
            client_id: order.client_id,
          });
          seenThisBatch.add(key);
          freeCash -= state.txFeeLamports();
          continue;
        }

        // Buys: respect the open-position cap, the per-mint reserve
        // cap, and the cash buffer, in that order.
        if (!committed.has(order.mint) && committed.size >= positionCap) {
          continue;
        }
        let ticket = asLamports(order.quote_lamports);
        const reserveCap = state.maxBuyLamports(order.mint);
        if (reserveCap <= 0n) continue;
        if (ticket > reserveCap) ticket = reserveCap;
        const spendable = freeCash - CASH_BUFFER_LAMPORTS;
        if (ticket > spendable) ticket = spendable;
        if (ticket <= 0n) continue;
        accepted.push({
          side: 'buy',
          mint: order.mint,
          quote_lamports: ticket,
          max_slippage_bps: saneSlippage(order.max_slippage_bps),
          client_id: order.client_id,
        });
        seenThisBatch.add(key);
        committed.add(order.mint);
        freeCash -= ticket + state.txFeeLamports();
      }
      return accepted;
  }
}
