import { useState } from "react";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TypedConfirmDialog } from "@/components/kz/typed-confirm";
import { renderWith } from "./utils";

function Harness({ onConfirm }: { onConfirm: () => void }) {
  const [open, setOpen] = useState(true);
  return <TypedConfirmDialog open={open} onOpenChange={setOpen} title="Forget everything in Atlas?" phrase="Atlas — Strategy Research" confirmLabel="Forget all" onConfirm={onConfirm} />;
}

describe("memory forget confirmation", () => {
  it("keeps the destructive action locked until the phrase matches exactly", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    renderWith(<Harness onConfirm={onConfirm} />);
    const button = screen.getByRole("button", { name: "Forget all" });
    const input = screen.getByLabelText(/to confirm/);
    expect(button).toBeDisabled();
    await user.type(input, "atlas — strategy research");
    expect(button).toBeDisabled(); // case-sensitive
    await user.clear(input);
    await user.type(input, "Atlas — Strategy Research  ");
    expect(button).toBeEnabled();
    await user.click(button);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
  it("submitting the form with a wrong phrase does nothing", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    renderWith(<Harness onConfirm={onConfirm} />);
    await user.type(screen.getByLabelText(/to confirm/), "Atlas{Enter}");
    expect(onConfirm).not.toHaveBeenCalled();
  });
});
