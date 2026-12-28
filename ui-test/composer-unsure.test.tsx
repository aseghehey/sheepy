// A message herdr-core cut off as it restarted (an update): it may or may
// not have gone through. Said as a note, not a failure, and kept in the
// box for the person to send again once they've looked: never sent again
// by itself (it could arrive twice).
import { describe, expect, it } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { Composer } from "../src/components/Composer";
import { callsOf, handlers } from "./tauri";

const MAYBE = "unsure: It may not have gone through: herdr-core restarted as it was sent (it was being updated). Look before sending it again.";

describe("a send that may not have gone through", () => {
  it("is a note, the message kept, sent once", async () => {
    handlers.send = () => Promise.reject(MAYBE);
    render(<Composer address="t1" working={false} />);
    const el = screen.getByPlaceholderText("Message Claude") as HTMLTextAreaElement;
    fireEvent.change(el, { target: { value: "deploy it" } });
    fireEvent.keyDown(el, { key: "Enter" });
    const note = await screen.findByRole("status");
    expect(note.textContent).toBe("It may not have gone through: herdr-core restarted as it was sent (it was being updated). Look before sending it again.");
    expect(note.className).toBe("banner info");
    expect(el.value).toBe("deploy it");
    expect(callsOf("send")).toHaveLength(1);
  });

  it("a failure is still a failure", async () => {
    handlers.send = () => Promise.reject("no terminal t1");
    render(<Composer address="t1" working={false} />);
    const el = screen.getByPlaceholderText("Message Claude") as HTMLTextAreaElement;
    fireEvent.change(el, { target: { value: "hi" } });
    fireEvent.keyDown(el, { key: "Enter" });
    await waitFor(() => expect(document.querySelector(".banner")?.className).toBe("banner"));
    expect(screen.queryByRole("status")).toBeNull();
  });
});
