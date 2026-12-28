import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { NextStep } from "./next-step";

let dir = "";
let file = "";
let clock = 0;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "next-step-"));
  file = join(dir, "next-step.json");
  clock = 1_800_000_000_000;
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});
type Options = { messageId?: string; activeTurnBehavior?: string };
// A Paseo API whose sends go to `on`. Throw there to fail one.
function api(on: (id: string, text: string, options: Options) => void) {
  return {
    agents: {
      ref: (id: string) => ({
        refresh: async () => ({ agent: { id, archivedAt: null } }),
        send: async (text: string, options: Options) => on(id, text, options),
      }),
    },
  } as unknown as PaseoApi;
}
const closed = () =>
  api(() => {
    throw Error("Caller-scoped context.paseo cannot be used after its handler returned");
  });
const saved = () => JSON.parse(readFileSync(file, "utf8")).outbox as Array<{ agentId: string; text: string }>;
const next = (wake: () => Promise<unknown> = () => Promise.reject(Error("connect ECONNREFUSED"))) =>
  new NextStep(file, wake, () => clock);

it("a kept API that fails doesn't stop the one an RPC brings", async () => {
  const n = next();
  const sent: string[] = [];
  n.use(closed());
  n.tell("a", "hello");
  await n.flush();
  expect(saved()).toHaveLength(1);
  await n.during(api((id, text) => sent.push(id + " " + text)));
  expect(sent).toEqual(["a hello"]);
  expect(saved()).toEqual([]);
});

it("never uses an RPC's API after that RPC", async () => {
  const n = next();
  const sent: string[] = [];
  await n.during(api((id) => sent.push(id)));
  n.tell("a", "hello");
  await n.flush();
  expect(sent).toEqual([]);
  expect(saved()).toHaveLength(1);
});

it("calls its own RPC when it keeps no API, or the kept one fails", async () => {
  for (const kept of [undefined, closed()]) {
    const sent: string[] = [];
    let wakes = 0;
    const n: NextStep = next(() => {
      wakes++;
      return n.during(api((_id, text) => sent.push(text)));
    });
    if (kept) n.use(kept);
    n.tell("a", "hello");
    await expect.poll(() => sent).toEqual(["hello"]);
    expect(saved()).toEqual([]);
    expect(wakes).toBe(1);
  }
});

// Paseo 0.23 also closes an RPC's API when the call times out after 30 s, while the handler still runs.
it("an RPC whose API closed before its handler ended loses nothing: the kept API or a fresh RPC sends it", async () => {
  for (const lasting of [true, false]) {
    const sent: string[] = [];
    const works = api((_id, text) => sent.push(text));
    let up = false;
    const n: NextStep = next(async () => up && n.during(works));
    if (lasting) n.use(works);
    n.tell("a", "hello");
    await n.during(closed());
    if (!lasting) {
      expect(sent).toEqual([]);
      expect(saved()).toHaveLength(1);
      up = true;
      clock += 3000;
    }
    await n.flush();
    expect(sent).toEqual(["hello"]);
    expect(saved()).toEqual([]);
  }
});

it("one agent's failing message holds back only its own later ones", async () => {
  const n = next();
  const sent: string[] = [];
  let down = true;
  n.use(
    api((id, text) => {
      if (id === "a" && down) throw Error("refused");
      sent.push(id + text);
    }),
  );
  n.tell("a", "1");
  n.tell("b", "1");
  n.tell("a", "2");
  await n.flush();
  expect(sent).toEqual(["b1"]);
  down = false;
  clock += 3000;
  await n.flush();
  expect(sent).toEqual(["b1", "a1", "a2"]);
  expect(saved()).toEqual([]);
});

it("waits longer after each failure, and gives up after a week with a line in the log", async () => {
  const n = next();
  let tries = 0;
  n.use(
    api(() => {
      tries++;
      throw Error("refused");
    }),
  );
  n.tell("a", "hello");
  const end = clock + 7 * 24 * 3600 * 1000;
  await n.flush();
  await n.flush();
  expect(tries).toBe(1);
  for (const stop = clock + 3600 * 1000; clock < stop; clock += 3000) await n.flush();
  expect(tries).toBeLessThan(20);
  expect(saved()).toHaveLength(1);
  clock = end + 1;
  await n.flush();
  expect(saved()).toEqual([]);
  expect(console.warn).toHaveBeenLastCalledWith(expect.stringContaining("gave up"));
});

it("sends a message an older version saved, under one ID across restarts", async () => {
  writeFileSync(file, JSON.stringify({ asks: {}, outbox: [{ agentId: "a", text: "hello" }] }));
  const ids: Array<string | undefined> = [];
  const fail = api((_id, _text, { messageId }) => {
    ids.push(messageId);
    throw Error("Connection lost");
  });
  for (let i = 0; i < 2; i++) {
    const n = next();
    n.use(fail);
    await n.flush();
  }
  expect(ids).toEqual([expect.any(String), ids[0]]);
});

it("steers only on a host that doesn't know queue, never after a send that may have arrived", async () => {
  const seen: Array<string | undefined> = [];
  const n = next();
  n.use(
    api((id, _text, { activeTurnBehavior }) => {
      seen.push(id + " " + activeTurnBehavior);
      if (activeTurnBehavior === "queue")
        throw id === "old" ? Object.assign(Error("invalid"), { name: "ZodError" }) : Error("Timed out");
    }),
  );
  n.tell("old", "hello");
  n.tell("new", "hello");
  await n.flush();
  expect(seen).toEqual(["old queue", "old steer", "new queue"]);
  expect(saved().map((m) => m.agentId)).toEqual(["new"]);
});
