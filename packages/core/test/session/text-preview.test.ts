import { describe, expect, test } from "bun:test"
import { previewText } from "@opencode/core/session/context-usage-classify"
import { SessionRecentText } from "@opencode/core/session/recent-text"
import { SubagentCompletion } from "@opencode/core/session/subagent-completion"

describe("SessionRecentText.clipTranscript", () => {
  test("keeps short values unchanged", () => {
    expect(SessionRecentText.clipTranscript("short")).toBe("short")
    expect(SessionRecentText.clipTranscript("😀".repeat(1_500))).toBe("😀".repeat(1_500))
  })

  test("keeps the head and tail and reports omitted code points", () => {
    const value = "a".repeat(1_500) + "b".repeat(1_500)
    expect(SessionRecentText.clipTranscript(value)).toBe(
      `${"a".repeat(1_000)}\n[… 1000 characters omitted …]\n${"b".repeat(1_000)}`,
    )
  })

  test("cuts on code point boundaries", () => {
    const value = "a" + "😀".repeat(2_000)
    expect(SessionRecentText.clipTranscript(value)).toBe(
      `${"a" + "😀".repeat(999)}\n[… 1 characters omitted …]\n${"😀".repeat(1_000)}`,
    )
    const lone = "\uD800".repeat(2_500)
    expect(SessionRecentText.clipTranscript(lone)).toBe(
      `${"\uD800".repeat(1_000)}\n[… 500 characters omitted …]\n${"\uD800".repeat(1_000)}`,
    )
  })
})

describe("previewText", () => {
  test("collapses whitespace and trims ends", () => {
    expect(previewText("  hello \n\t world  ")).toBe("hello world")
    expect(previewText("   \n\t ")).toBe("")
  })

  test("keeps only the requested prefix length", () => {
    expect(previewText("  alpha   beta  gamma  ", 10)).toBe("alpha beta")
    expect(previewText("  alpha   beta  gamma  ", 2)).toBe("al")
    expect(previewText("a b c", 4)).toBe("a b ")
    expect(previewText("abc", 0)).toBe("")
  })

  test("handles surrogate pairs without loading the whole string", () => {
    expect(previewText(`  ${"word ".repeat(100_000)}`, 11)).toBe("word word w")
    expect(previewText("a 😀", 5)).toBe("a 😀")
    expect(previewText("a 😀", 2)).toBe("a ")
  })

  test("preserves negative slice semantics", () => {
    expect(previewText("abc", -1)).toBe("ab")
    expect(previewText("  a   b  ", -1)).toBe("a ")
    expect(previewText("abc", -2)).toBe("a")
  })

  test("matches slice semantics for fractional and NaN budgets", () => {
    expect(previewText("a b c d", 4.5)).toBe("a b ")
    expect(previewText("abc", NaN)).toBe("")
    expect(previewText("abc", 0.5)).toBe("")
  })

  test("collapses Unicode whitespace", () => {
    expect(previewText("a\u00a0\u2003b")).toBe("a b")
    expect(previewText("\u00a0\u3000alpha\u00a0beta\u00a0")).toBe("alpha beta")
  })

  test("stops scanning a large unbroken word at the preview budget", () => {
    const word = "x".repeat(5_000_000)
    expect(previewText(word, 56)).toBe("x".repeat(56))
    expect(previewText(`  ${word}  tail`, 10)).toBe("xxxxxxxxxx")
  })
})

describe("SubagentCompletion.truncate", () => {
  test("returns values within the budget unchanged", () => {
    expect(SubagentCompletion.truncate("abc", 3)).toBe("abc")
    expect(SubagentCompletion.truncate("😀".repeat(3), 3)).toBe("😀".repeat(3))
  })

  test("ends with an ellipsis without splitting a surrogate pair", () => {
    expect(SubagentCompletion.truncate("abcdef", 4)).toBe("abc…")
    expect(SubagentCompletion.truncate("😀".repeat(4), 3)).toBe("😀😀…")
    expect(SubagentCompletion.truncate("abc", 1)).toBe("…")
    expect(SubagentCompletion.truncate("", 0)).toBe("")
  })

  test("preserves nonempty zero and negative budget semantics", () => {
    expect(SubagentCompletion.truncate("abc", 0)).toBe("ab…")
    expect(SubagentCompletion.truncate("abc", -1)).toBe("a…")
    expect(SubagentCompletion.truncate("😀😀😀", -1)).toBe("😀…")
  })

  test("preserves fractional and NaN budget semantics", () => {
    expect(SubagentCompletion.truncate("abc", 1.5)).toBe("…")
    expect(SubagentCompletion.truncate("abcdef", 2.5)).toBe("a…")
    expect(SubagentCompletion.truncate("abc", NaN)).toBe("…")
    expect(SubagentCompletion.truncate("😀😀😀", NaN)).toBe("…")
  })
})
