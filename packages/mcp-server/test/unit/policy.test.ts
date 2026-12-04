import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PolicyEngine, SessionGrant } from "../../src/policy/policy.js";
import { AppNameSchema, ConfigSchema, Permission } from "../../src/config/schema.js";
import { PolicyDeniedError } from "../../src/util/errors.js";
import { Logger } from "../../src/util/logging.js";

const logger = new Logger({ level: "error", redact: [] });
const tools = [
  "app.list_containers",
  "app.list",
  "app.get",
  "app.search",
  "app.create",
  "app.update",
  "app.delete",
  "app.action",
];

describe("PolicyEngine", () => {
  for (const permission of ["off", "read", "readwrite"] as const) {
    for (const app of AppNameSchema.options) {
      it(`enforces ${permission} for all ${app} operations`, () => {
        const policy = new PolicyEngine(
          ConfigSchema.parse({ permissions: { default: permission } }),
          logger
        );
        for (const toolName of tools) {
          const call = () => policy.assertAllowed({ toolName, app, action: "show" });
          if (
            permission === "readwrite" ||
            (permission === "read" && tools.indexOf(toolName) < 4)
          ) {
            assert.doesNotThrow(call);
          } else {
            assert.throws(call, PolicyDeniedError);
          }
        }
      });
    }
  }

  it("defaults to off and rejects unknown operations even with readwrite", () => {
    const denied = new PolicyEngine(ConfigSchema.parse({}), logger);
    assert.throws(
      () => denied.assertAllowed({ toolName: "app.list", app: "notes" }),
      PolicyDeniedError
    );
    const allowed = new PolicyEngine(
      ConfigSchema.parse({ permissions: { default: "readwrite" } }),
      logger
    );
    for (const toolName of ["app.unknown", "macos.run_template", "macos.run_script"]) {
      assert.throws(() => allowed.assertAllowed({ toolName, app: "notes" }), PolicyDeniedError);
    }
  });

  it("applies explicit app overrides to an all-app grant", () => {
    const policy = new PolicyEngine(
      ConfigSchema.parse({
        permissions: { default: "readwrite", apps: { mail: "off", notes: "read" } },
      }),
      logger
    );
    assert.equal(policy.getPermissions().mail, "off");
    assert.equal(policy.getPermissions().notes, "read");
    assert.equal(policy.getPermissions().calendar, "readwrite");
  });

  it("intersects session grants with the ceiling for every permission pair", () => {
    const permissions: Permission[] = ["off", "read", "readwrite"];
    for (const ceiling of permissions) {
      for (const requested of permissions) {
        const grant: SessionGrant = Object.fromEntries(
          AppNameSchema.options.map((app) => [app, requested])
        );
        const policy = new PolicyEngine(
          ConfigSchema.parse({ permissions: { default: ceiling } }),
          logger,
          () => grant
        );
        const expected =
          permissions[Math.min(permissions.indexOf(ceiling), permissions.indexOf(requested))];
        for (const app of AppNameSchema.options) {
          assert.equal(policy.getPermissions()[app], expected);
        }
      }
    }
  });

  it("intersects live session grants with the ceiling and fails closed on revocation", () => {
    let grant: SessionGrant | undefined = { notes: "readwrite", calendar: "read" };
    const policy = new PolicyEngine(
      ConfigSchema.parse({
        permissions: { default: "off", apps: { notes: "read", calendar: "readwrite" } },
      }),
      logger,
      () => grant
    );
    assert.equal(policy.getPermissions().notes, "read");
    assert.equal(policy.getPermissions().calendar, "read");
    assert.equal(policy.getPermissions().mail, "off");
    assert.throws(() => policy.assertAllowed({ toolName: "app.update", app: "notes" }));
    grant = JSON.parse('{"calendar":"invalid"}');
    assert.throws(() => policy.assertAllowed({ toolName: "app.list", app: "calendar" }));
    grant = undefined;
    assert.throws(() => policy.assertAllowed({ toolName: "app.list", app: "calendar" }));
  });

  it("allows only now_playing as a read-only action", () => {
    const policy = new PolicyEngine(
      ConfigSchema.parse({ permissions: { default: "read" } }),
      logger
    );
    assert.doesNotThrow(() =>
      policy.assertAllowed({
        toolName: "app.action",
        app: "music",
        action: "now_playing",
      })
    );
    for (const app of ["mail", "messages", "finder", "safari", "music"] as const) {
      for (const action of ["send", "move", "do_javascript", "play", "unknown"]) {
        assert.throws(
          () => policy.assertAllowed({ toolName: "app.action", app, action }),
          PolicyDeniedError
        );
      }
    }
  });
});
