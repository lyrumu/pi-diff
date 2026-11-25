import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";

export interface ShellTarget {
  path: string;
  followSymlinks: boolean;
  observeOnly?: boolean;
}

interface Token {
  text: string;
  operator: boolean;
  literal: boolean;
  expandHome?: boolean;
}

/** Read literal words without evaluating shell code or expanding variables. */
function tokenize(command: string): Token[] | undefined {
  const tokens: Token[] = [];
  let text = "";
  let started = false;
  let literal = true;
  let expandHome = false;
  let quote = "";
  const flush = () => {
    if (started) tokens.push({ text, operator: false, literal, expandHome });
    text = ""; started = false; literal = true; expandHome = false;
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === "\\" && quote !== "'") {
      const next = command[++i];
      if (next === undefined) return undefined;
      if (next === "\n") continue;
      if (quote === '"' && !['"', "\\", "$", "`"].includes(next)) text += "\\";
      text += next; started = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = "";
      else {
        if (quote === '"' && (ch === "$" || ch === "`")) literal = false;
        text += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; started = true; continue; }
    if (ch === "#" && !started) {
      while (i < command.length && command[i] !== "\n") i++;
      i--; continue;
    }
    if (ch === "\n" || /[;&|<>]/.test(ch)) {
      // A numeric word immediately before a redirect is a file descriptor.
      const fd = /[<>]/.test(ch) && started && /^\d+$/.test(text) ? text : "";
      if (fd) { text = ""; started = false; }
      flush();
      const previous = tokens.at(-1);
      if (ch === "\n" && previous?.operator && ["&&", "||", "|"].includes(previous.text)) continue;
      let op = ch;
      if (["&&", "||", ">>", "<<", ">|", ">&", "<&", "&>"].includes(ch + command[i + 1])) op += command[++i];
      tokens.push({ text: fd + op, operator: true, literal: true });
      continue;
    }
    if (ch === " " || ch === "\t") { flush(); continue; }
    // Subshells, process substitutions and heredocs require a real shell parser.
    if (ch === "(" || ch === ")" || ch === "`") return undefined;
    if (/[\$*?\[\]{}]/.test(ch)) literal = false;
    if (!started && ch === "~") expandHome = true;
    text += ch; started = true;
  }
  if (quote) return undefined;
  flush();
  return tokens;
}

/**
 * Candidate files only: a target is reported as changed only after comparing bytes.
 * shortcut: literal local commands only; add explicit resolvers when more command forms are needed.
 */
export async function shellTargets(command: string, cwd: string): Promise<{ targets: ShellTarget[]; incomplete: boolean }> {
  const tokens = tokenize(command);
  if (!tokens || tokens.some((token) => token.operator && /<<|&>/.test(token.text))) return { targets: [], incomplete: true };
  const targets: ShellTarget[] = [];
  let incomplete = false;
  let directory: string | undefined = cwd;
  let conditionalDirectory = false;
  const path = (token: Token) => {
    if (!token.literal || !token.text) { incomplete = true; return undefined; }
    const value = token.expandHome && (token.text === "~" || token.text.startsWith("~/"))
      ? homedir() + token.text.slice(1) : token.text;
    if (isAbsolute(value)) return resolve(value);
    if (directory === undefined) { incomplete = true; return undefined; }
    return resolve(directory, value);
  };
  const add = (token: Token, followSymlinks: boolean) => {
    const value = path(token);
    if (value && value !== "/dev/null") targets.push({ path: value, followSymlinks });
  };
  for (let start = 0; start < tokens.length;) {
    const previous = tokens[start - 1]?.text;
    // A successful directory change is guaranteed only for the rest of its && chain.
    if (conditionalDirectory && previous !== "&&") directory = undefined;
    let end = start;
    while (end < tokens.length && !(tokens[end]!.operator && ["&&", "||", ";", "\n", "|", "&"].includes(tokens[end]!.text))) end++;
    const separator = tokens[end]?.text;
    if (separator === "||" || separator === "&") incomplete = true;
    const args: Token[] = [];
    for (let i = start; i < end; i++) {
      const token = tokens[i]!;
      if (!token.operator) { args.push(token); continue; }
      const operand = tokens[++i];
      if (!operand || operand.operator) { incomplete = true; continue; }
      if (/^\d*[>][&]$|^\d*<[&]$/.test(token.text)) {
        if (!/^\d+$|^-$/.test(operand.text)) incomplete = true;
      } else if (/^\d*(>|>>|>\|)$/.test(token.text)) add(operand, true);
      else if (!/^\d*<$/.test(token.text)) incomplete = true;
    }
    start = end + 1;
    if (!args.length) continue;
    if (args.some((token) => !token.literal)) incomplete = true;
    const name = args.shift()!;
    if (!name.literal) { incomplete = true; continue; }
    const tool = basename(name.text);
    const invoked = name.text === "builtin" || name.text === "command"
      ? args.find((arg) => arg.text !== "--" && arg.text !== "-p")?.text : name.text;
    if (invoked && ["cd", "pushd", "popd", "source", ".", "eval"].includes(invoked)) {
      const target = args[0];
      conditionalDirectory = true;
      if (name.text === "cd" && args.length === 1 && target && !target.text.startsWith("-") && separator === "&&" && previous !== "||" && previous !== "|") {
        directory = path(target);
      } else {
        incomplete = true;
        directory = undefined;
      }
      continue;
    }
    if (["cat", "grep", "rg", "ls", "pwd", "head", "tail", "wc", "stat", "readlink", "echo", "printf", "test", "[", "true", "false"].includes(tool)) {
      if (args.some((arg) => arg.text.startsWith("--pre"))) incomplete = true;
      // Observed paths never establish write ownership.
      if (["cat", "grep", "head", "tail", "wc", "stat", "readlink"].includes(tool)) {
        for (const arg of args.filter((arg) => arg.literal && !arg.text.startsWith("-"))) {
          const file = path(arg);
          if (file && (tool === "cat" || await stat(file).then((info) => info.isFile(), () => false))) targets.push({ path: file, followSymlinks: true, observeOnly: true });
        }
      }
      continue;
    }
    if (tool === "git" && ["status", "diff", "log", "show", "rev-parse", "ls-files", "ls-tree", "check-ignore"].includes(args[0]?.text ?? "")) {
      if (args.some((arg) => /^--(?:output|ext-diff)/.test(arg.text))) incomplete = true;
      continue;
    }
    if (tool === "find") {
      if (args.some((arg) => /^-(?:exec|execdir|delete|fprint|fprintf|fls|ok|okdir)/.test(arg.text))) incomplete = true;
      continue;
    }
    const flags: Record<string, RegExp> = {
      cp: /^-[fpvn]+$|^--(?:force|preserve|verbose|no-clobber)$/,
      mv: /^-[fvn]+$|^--(?:force|verbose|no-clobber)$/,
      rm: /^-[frRdv]+$|^--(?:force|recursive|dir|verbose)$/,
      touch: /^-[amc]+$|^--no-create$/,
      chmod: /^-[vcf]+$/,
      tee: /^-a$|^--append$/,
      ln: /^-[sfnv]+$/,
    };
    if (tool === "sed") {
      if (args[0]?.text !== "-i") { incomplete = true; continue; }
      const inputs = args.slice(1);
      if (inputs[0]?.text === "") inputs.shift(); // BSD sed's empty backup suffix.
      const expression = inputs.shift();
      // sed's e/w/r commands and flags can access paths hidden inside the expression.
      if (!expression?.literal || !/^s([^\w\s\\]).*\1.*\1g?$/.test(expression.text)) incomplete = true;
      if (!inputs.length || inputs.some((arg) => arg.text.startsWith("-"))) { incomplete = true; continue; }
      for (const arg of inputs) add(arg, false);
      continue;
    }
    const allowed = flags[tool];
    if (!allowed) { incomplete = true; continue; }
    let operands = args;
    if (tool !== "chmod") {
      let i = 0;
      while (i < args.length && args[i]!.text.startsWith("-")) {
        if (args[i]!.text === "--") { i++; break; }
        if (!allowed.test(args[i]!.text)) { incomplete = true; break; }
        i++;
      }
      if (i < args.length && args[i]!.text.startsWith("-") && args[i - 1]?.text !== "--") continue;
      operands = args.slice(i);
    } else {
      while (operands[0] && allowed.test(operands[0].text)) operands = operands.slice(1);
      const mode = operands.shift();
      if (!mode?.literal || !/^[0-7]{3,4}$|^[ugoa]*[+=-][rwxXstugo,+=-]+$/.test(mode.text)) { incomplete = true; continue; }
      if (operands[0]?.text === "--") operands.shift();
    }
    if (!operands.length) { incomplete = true; continue; }
    if (tool === "cp" || tool === "mv" || tool === "ln") {
      const target = operands.pop()!;
      const destination = path(target);
      if (!destination || !operands.length) { incomplete = true; continue; }
      let intoDirectory = target.text.endsWith("/");
      if (!intoDirectory) {
        try { intoDirectory = (await stat(destination)).isDirectory(); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") incomplete = true; }
      }
      if (operands.length > 1 && !intoDirectory) incomplete = true;
      for (const source of operands) {
        const from = path(source);
        if (!from) continue;
        if (tool === "mv") targets.push({ path: from, followSymlinks: false });
        targets.push({ path: intoDirectory ? join(destination, basename(from)) : destination, followSymlinks: tool === "cp" });
      }
    } else for (const operand of operands) add(operand, tool === "touch" || tool === "chmod" || tool === "tee");
  }
  return { targets, incomplete };
}
