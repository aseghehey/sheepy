// Secrets hidden from notifications' text (src/lib/secrets.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { hideSecrets, HIDDEN } from "../src/lib/secrets.js";

test("keys with a prefix of their own are hidden, wherever they are", () => {
  const keys = {
    anthropic: "sk-ant-api03-abcdefghijklmnop",
    openai: "sk-proj-abcdefghijklmnop",
    stripe: "sk_live_51Habc123def456",
    stripeRestricted: "rk_test_51Habc123def456",
    github: "ghp_abcdefghijklmnopqrstuvwxyz0123",
    githubFine: "github_pat_11ABCDEFG0123456789_abcdefghij",
    slack: "xoxb-1234567890-abcdefghij",
    aws: "AKIAIOSFODNN7EXAMPLE",
    google: "AIzaSyA-abcdefghijklmnopqrstuvwxyz012",
    jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcdefghijklmnop",
  };
  for (const [what, key] of Object.entries(keys)) {
    assert.equal(hideSecrets(`Rotated it to ${key} just now`), `Rotated it to ${HIDDEN} just now`, what);
  }
});

test("a bearer token, an Authorization header, a URL's password, and a value named as secret", () => {
  assert.equal(hideSecrets("curl -H 'Authorization: Bearer sk-live-51Habc123' https://api.example.com"),
    `curl -H 'Authorization: Bearer ${HIDDEN}' https://api.example.com`);
  assert.equal(hideSecrets("Authorization: Basic dXNlcjpodW50ZXIy"), `Authorization: Basic ${HIDDEN}`);
  assert.equal(hideSecrets("git clone https://deploy:s3cr3tpass@git.example.com/shop.git"), `git clone https://deploy:${HIDDEN}@git.example.com/shop.git`);
  assert.equal(hideSecrets("export STRIPE_API_KEY=abcd1234efgh && npm start"), `export STRIPE_API_KEY=${HIDDEN} && npm start`);
  assert.equal(hideSecrets('{"client_secret": "abcd1234efgh", "user": "ann"}'), `{"client_secret": "${HIDDEN}", "user": "ann"}`);
  assert.equal(hideSecrets("mysql --password=hunter22 shop"), `mysql --password=${HIDDEN} shop`);
  assert.equal(hideSecrets("Set STRIPE_API_KEY=sk_live_51Habc123def456."), `Set STRIPE_API_KEY=${HIDDEN}.`, "a key named as one: hidden once");
});

test("ordinary words are left alone, and anything that isn't text", () => {
  for (const text of ["Reset your password before deploying", "The token limit was reached", "Basic setup is done",
    "Migrated 40 files.", "Run make deploy?", "Edit src/sk-board.js?", "https://example.com/a:b@c"]) {
    assert.equal(hideSecrets(text), text);
  }
  assert.equal(hideSecrets(null), null);
  assert.equal(hideSecrets(undefined), undefined);
});
