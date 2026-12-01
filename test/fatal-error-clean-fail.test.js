const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

global.window = global;

eval(
  fs.readFileSync(
    path.join(__dirname, "..", "lib", "dpctf-testharness.js"),
    "utf8",
  ),
);

// Minimal stand-in for WPT's async_test: step_func_done runs the callback,
// records an assertion failure instead of letting it escape, then calls done().
function mockTest(phase) {
  const fake = {
    phase,
    phases: { COMPLETE: 4 },
    failure: null,
    done: false,
  };
  fake.step_func_done = (fn) => () => {
    try {
      fn();
    } catch (error) {
      fake.failure = error.message;
    }
    fake.done = true;
  };
  return fake;
}

test("failDpctfTests fails each running test with the diagnostic", () => {
  global.assert_unreached = (message) => {
    throw new Error(message);
  };
  const first = mockTest(1);
  const second = mockTest(1);
  const running = [first, second];

  failDpctfTests(running, "TIMEOUT: reinit gate was not reached");

  assert.strictEqual(first.failure, "TIMEOUT: reinit gate was not reached");
  assert.strictEqual(second.failure, "TIMEOUT: reinit gate was not reached");
  assert.strictEqual(first.done, true);
  assert.strictEqual(second.done, true);
  assert.deepStrictEqual(running, []);
});

test("failDpctfTests leaves already-completed tests untouched", () => {
  global.assert_unreached = (message) => {
    throw new Error(message);
  };
  const completed = mockTest(4);
  const running = [completed];

  failDpctfTests(running, "boom");

  assert.strictEqual(completed.done, false);
  assert.strictEqual(completed.failure, null);
});

test("Player.fatal errors have a dedicated event name", () => {
  eval(
    fs.readFileSync(path.join(__dirname, "..", "lib", "player.js"), "utf8"),
  );
  assert.strictEqual(Player.PLAYER_EVENT_ERROR, "onPlayerError");
});
