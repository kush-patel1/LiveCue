import { render, screen, fireEvent } from "@testing-library/react";
import { useState } from "react";
import { DialogBox } from "./DialogBox";

function Harness({ onClose }: { onClose: () => void }) {
  const [a, setA] = useState("");
  const [b, setB] = useState("");
  return (
    <DialogBox onClose={() => onClose()} label="Test dialog">
      <input aria-label="first" value={a} onChange={(e) => setA(e.target.value)} />
      <input aria-label="second" value={b} onChange={(e) => setB(e.target.value)} />
    </DialogBox>
  );
}

test("is a labelled dialog and focuses its first field", () => {
  render(<Harness onClose={() => {}} />);
  expect(screen.getByRole("dialog", { name: "Test dialog" })).toBeInTheDocument();
  expect(screen.getByLabelText("first")).toHaveFocus();
});

test("Escape closes it", () => {
  const onClose = jest.fn();
  render(<Harness onClose={onClose} />);
  fireEvent.keyDown(document, { key: "Escape" });
  expect(onClose).toHaveBeenCalledTimes(1);
});

test("typing in a later field keeps focus there (no jump back on re-render)", () => {
  render(<Harness onClose={() => {}} />);
  const second = screen.getByLabelText("second");
  second.focus();
  fireEvent.change(second, { target: { value: "hello" } });
  expect(second).toHaveFocus();
});
