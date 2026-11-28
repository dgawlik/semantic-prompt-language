# Security Review

Ranked by severity and likely impact. Medium-severity files are ordered by the consequences described in the supplied reviews.

## 1. `src/vm.ts` — High

- **Evidence:** `LOAD_LOCAL`, `LOAD_INPUT`, `LOAD_STATE`, `DUP`, and `PUSH_CONST` deep-clone values without calling `checkMemory()`. The operand-stack limit counts slots rather than bytes. Separately, capability checks run only when the optional `authorizedCapabilities` list is supplied.
- **Impact:** Repeatedly cloning large values can exceed the configured memory limit. If authorization is omitted, effect opcodes can reach the dispatcher without VM capability checks.
- **Remediation:** Account for allocations and duplicated values on every relevant opcode, checking limits before excessive allocation where practical. Require an authorization list or deny capabilities by default, and authorize effects at invocation time.

## 2. `src/cli.ts` — Medium

- **Evidence:** `cmdInit` checks paths with `fs.existsSync` and then writes with `fs.writeFileSync`. A dangling symlink is missed by the check but followed by the write.
- **Impact:** Running `spl init` in an attacker-prepared directory can create a file at a symlink target outside the scaffold directory, without `--force`.
- **Remediation:** Inspect paths with `lstat`, reject symlinks, and use exclusive creation with no-follow semantics where supported. Preserve the existing-file refusal behavior unless `--force` is supplied.

## 3. `src/types.ts` — Medium

- **Evidence:** Runtime record validation accepts a missing nullable field and inserts `null`, while generated JSON Schema marks every record field as required. The JSON Schema validator also ignores unsupported constraints—for example, it checks only that a value is a string for `"string"` schemas, not constraints such as `pattern` or `minLength`.
- **Impact:** Runtime validation can accept records that the generated schema rejects, or values that violate schema constraints when validation is used as a trust boundary.
- **Remediation:** Reject missing fields unless optionality is explicit in the type model, and keep runtime validation and schema generation consistent. Implement supported schema keywords or reject schemas containing unsupported constraints.

## Files reviewed with no findings

`src/index.ts` and `src/lexer.ts` had empty findings lists. Other reviewed files had findings but are not included in this top-three ranking. Unreadable files were skipped.