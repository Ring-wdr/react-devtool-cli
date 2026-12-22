import { UsageError } from "./errors.js";

export function toCamelCase(value) {
  return value.replace(/-([a-z])/g, (_, char) => char.toUpperCase());
}

export function toKebabCase(value) {
  return value.replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`);
}

function editDistance(left, right) {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row += 1) {
    const current = [row];
    for (let column = 1; column <= right.length; column += 1) {
      current[column] = Math.min(
        previous[column] + 1,
        current[column - 1] + 1,
        previous[column - 1] + (left[row - 1] === right[column - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[right.length];
}

export function findClosest(value, candidates) {
  const ranked = candidates
    .map((candidate) => ({ candidate, distance: editDistance(value, candidate) }))
    .sort((left, right) => left.distance - right.distance);
  return ranked[0]?.distance <= Math.max(2, Math.floor(value.length / 3)) ? ranked[0].candidate : null;
}

export function coerceOption(name, spec, raw) {
  const flag = `--${toKebabCase(name)}`;
  const fail = (expected) => new UsageError(`Invalid value for ${flag}: ${JSON.stringify(raw)}. Expected ${expected}.`, {
    code: spec.invalidCode ?? "invalid-option-value",
    details: { option: flag, value: raw },
  });

  if (spec.type === "boolean") {
    if (raw === true || raw === "true") {
      return true;
    }
    if (raw === false || raw === "false") {
      return false;
    }
    throw fail("true or false");
  }

  if (spec.type === "integer") {
    const value = typeof raw === "string" && raw.trim() === "" ? Number.NaN : Number(raw);
    const minimum = spec.minimum ?? 0;
    if (!Number.isInteger(value) || value < minimum) {
      throw fail(minimum === 1 ? "a positive integer" : `an integer of at least ${minimum}`);
    }
    return value;
  }

  const value = String(raw);
  if (spec.enum && !spec.enum.includes(value)) {
    throw fail(`one of ${spec.enum.join(", ")}`);
  }
  return value;
}

// Splits tokens into words and raw option values. `optionSpecs` decides which flags take a value, so text such
// as "007", "true", or "" reaches the command exactly as typed.
export function tokenize(argv, optionSpecs) {
  const words = [];
  const rawOptions = {};
  const knownFlags = Object.keys(optionSpecs).map(toKebabCase);

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--") {
      words.push(...argv.slice(index + 1));
      break;
    }
    if (!token.startsWith("--")) {
      words.push(token);
      continue;
    }

    const separator = token.indexOf("=");
    const flag = separator === -1 ? token.slice(2) : token.slice(2, separator);
    const name = toCamelCase(flag);
    const spec = Object.hasOwn(optionSpecs, name) ? optionSpecs[name] : null;
    if (!spec) {
      const suggestion = findClosest(flag, knownFlags);
      throw new UsageError(`Unknown option --${flag}.${suggestion ? ` Did you mean --${suggestion}?` : ""}`, {
        code: "unknown-option",
        details: { option: `--${flag}`, validOptions: knownFlags.map((known) => `--${known}`) },
      });
    }

    if (separator !== -1) {
      rawOptions[name] = token.slice(separator + 1);
      continue;
    }

    const next = argv[index + 1];
    if (spec.type === "boolean") {
      if (next === "true" || next === "false") {
        rawOptions[name] = next;
        index += 1;
      } else {
        rawOptions[name] = true;
      }
      continue;
    }

    const nextIsFlag = next?.startsWith("--") && knownFlags.includes(next.slice(2).split("=")[0]);
    if (next === undefined || nextIsFlag) {
      throw new UsageError(`Option --${flag} needs a value.`, {
        code: "missing-option-value",
        details: { option: `--${flag}` },
        hint: nextIsFlag ? `To pass "${next}" as the value, write --${flag}=${next}.` : undefined,
      });
    }
    rawOptions[name] = next;
    index += 1;
  }

  return { words, rawOptions };
}
