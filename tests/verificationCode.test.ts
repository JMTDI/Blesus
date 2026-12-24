import { test } from "node:test";
import assert from "node:assert/strict";
import { findVerificationCode as find } from "../src/lib/verificationCode.ts";

test("finds codes in the usual wordings", () => {
  assert.equal(find("G-482913 is your Google verification code", ""), "482913");
  assert.equal(find("Your login code", "Hi Sam,\n\n731 004\n\nIt expires in 10 minutes."), "731004");
  assert.equal(find("[GitHub] Please verify your device", "Verification code: 80412273"), "80412273");
  assert.equal(find("Sign in", "Enter this code to continue: K7Q2XD. Ignore this if it wasn't you."), "K7Q2XD");
  assert.equal(find("Your one-time passcode", "Use 5521 within five minutes."), "5521");
  assert.equal(find("Security", "Your code is 2024."), "2024");
});

test("leaves other numbers alone", () => {
  assert.equal(find("Your invoice", "Total $1299.00 for order #482913"), null);
  assert.equal(find("Newsletter", "In 2024 we shipped 3000 parcels."), null);
  assert.equal(find("Sale!", "Your discount code is SAVE2024"), null);
  assert.equal(find("Verification code", "Call us on 555 123 4567. © 2025"), null);
  assert.equal(find("Your security code", `Tap https://example.com/c/123456 to continue.`), null);
  assert.equal(find("Verification code", `${"Lorem ipsum dolor sit amet. ".repeat(5)}Ref 998877`), null);
});

test("picks the code nearest the phrase", () => {
  assert.equal(
    find("Account 100200", "Your verification code is 664422. Request 9911 was made today."),
    "664422",
  );
});
