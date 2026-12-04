// The person's own messages: lists, code and links drawn, every character kept.
import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { Markdown } from "../src/components/Markdown";

const TYPED = 'for spec in a:1,2; do f=${spec%%:*}; for l in ${${spec#*:}//,/ }; do echo "$f"; done; done\n# **not bold**\n_still_ as typed ~/a ~/b \\* &amp;\n\n- milk\n- [ ] eggs\n\n1. first\n2. second\n\n`ls -la` and https://example.com';

describe("the person's own messages", () => {
  it("draw lists, code and links, and keep every other character as typed", () => {
    const { container } = render(<Markdown text={TYPED} typed />);
    const text = container.textContent ?? "";
    for (const kept of ["${spec%%:*}", "${${spec#*:}//,/ }", "# **not bold**", "_still_", "~/a ~/b", "\\*", "&amp;"]) expect(text).toContain(kept);
    expect(container.querySelector("h1, em, strong, del")).toBeNull();
    expect([...container.querySelectorAll("ul > li")].map((li) => li.textContent?.trim())).toEqual(["milk", "eggs"]);
    expect(container.querySelector('ul input[type="checkbox"]')).toBeTruthy();
    expect(container.querySelectorAll("ol > li").length).toBe(2);
    expect(container.querySelector("code")!.textContent).toBe("ls -la");
    expect(container.querySelector("a")!.getAttribute("href")).toBe("https://example.com");
    expect(container.querySelector("p")!.textContent).toContain('done; done\n# **not bold**\n_still_');
  });

  it("an agent's reply still gets all of Markdown", () => {
    const { container } = render(<Markdown text={"# Title\n\n**bold** and _em_"} />);
    expect(container.querySelector("h1")).toBeTruthy();
    expect(container.querySelector("strong")).toBeTruthy();
    expect(container.querySelector("em")).toBeTruthy();
  });
});
