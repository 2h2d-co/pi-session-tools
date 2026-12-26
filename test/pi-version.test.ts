import assert from "node:assert/strict";
import test from "node:test";
import { VERSION } from "@earendil-works/pi-coding-agent";
import { atLeastVersion, requirePiVersion } from "../src/pi-version.ts";

test("requires Pi 1.12.0 or later at load time", () => {
  for (const version of ["1.12.0", "1.12.1", "1.13.0", "2.0.0"]) {
    assert.equal(atLeastVersion(version, "1.12.0"), true, version);
  }
  for (const version of [
    "0.99.0",
    "0.99.2",
    "1.0.4",
    "1.1.0",
    "1.2.0",
    "1.3.0",
    "1.4.0",
    "1.4.9",
    "1.5.0",
    "1.5.1",
    "1.5.2",
    "1.6.0",
    "1.6.1",
    "1.7.0",
    "1.8.0",
    "1.9.0",
    "1.9.1",
    "1.10.0",
    "1.11.0",
    "1.12.0-rc.1",
    "",
    "latest",
    undefined,
  ]) {
    assert.equal(atLeastVersion(version, "1.12.0"), false, String(version));
  }
  assert.doesNotThrow(() => requirePiVersion("pi-session-tools", VERSION));
  assert.throws(() => requirePiVersion("pi-session-tools", "1.11.0"), {
    message:
      "pi-session-tools requires Pi 1.12.0 or later, but the running Pi reports Pi 1.11.0. " +
      "Exit Pi and start Pi 1.12.0 or later. /reload cannot upgrade the running runtime.",
  });
});
