import { describe, expect, test } from "bun:test";
import { dropped } from "./drop";

const item = (name: string, isDirectory: boolean) => ({
  kind: "file",
  webkitGetAsEntry: () => ({ name, isDirectory }),
});

const drop = (files: File[], items: unknown[]) =>
  dropped({ files, items } as unknown as Pick<DataTransfer, "files" | "items">);

describe("dropped", () => {
  test("a folder among the files is told apart", () => {
    const photo = new File(["x"], "photo.jpg", { type: "image/jpeg" });
    const res = drop(
      [photo, new File([], "Holiday")],
      [item("photo.jpg", false), item("Holiday", true)],
    );
    expect(res.files).toEqual([photo]);
    expect(res.folders).toEqual(["Holiday"]);
  });

  test("a file without an extension, or named like the folder, still goes", () => {
    const readme = new File(["x"], "README");
    expect(drop([readme], [item("README", false)]).files).toEqual([readme]);
    const [real, folder] = [new File(["a"], "x"), new File([], "x")];
    const both = drop([real, folder], [item("x", false), item("x", true)]);
    expect(both.files.length).toBe(1);
    expect(both.files[0]).toBe(real);
    expect(drop([folder, real], [item("x", true), item("x", false)]).files[0]).toBe(real);
  });

  test("a browser that leaves folders out of the files loses none of them", () => {
    const real = new File(["x"], "x");
    const res = drop([real], [item("x", true), item("x", false)]);
    expect(res.files[0]).toBe(real);
    expect(res.folders).toEqual(["x"]);
  });
});
