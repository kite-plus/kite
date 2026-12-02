import { readFile } from "node:fs/promises";
import path from "node:path";

import type { Page } from "@playwright/test";

import { appendTo, bodyOf, expect, hold, saveOnly, test } from "./fixtures";

const savedAt = /^Saved at /;

/** openedId is the id a new post moved to once its first save gave it one. */
async function openedId(page: Page): Promise<string> {
  await expect(page).toHaveURL(/\/admin\/content\/post\/[0-9A-Z]{26}$/);
  return new URL(page.url()).pathname.split("/").at(-1) ?? "";
}

test("a new post is saved to a file of its own", async ({ page, site }) => {
  await page.goto("/admin/content/post/new");
  // It starts in the site's default category, which nothing in kite.yaml names.
  await expect(page.getByRole("button", { name: "Uncategorized" })).toBeVisible();
  await page.getByRole("textbox", { name: "Title" }).fill("A walk in the hills");
  await bodyOf(page).click();
  await page.keyboard.type("The path climbed through the pines.");
  await page.keyboard.press("ControlOrMeta+s");

  const id = await openedId(page);
  await expect(page.getByText(savedAt)).toBeVisible();
  const text = await site.textOf(id);
  expect(text).toContain("title: A walk in the hills");
  expect(text).toContain("categories:\n  - Uncategorized");
  expect(text).toContain("The path climbed through the pines.");
});

test("text typed while a save is in flight stays unsaved until the next save", async ({ page, site }) => {
  const post = site.posts["slow-save"];
  const save = await hold(page, "PUT", `**/api/v1/contents/${post.id}`);
  await page.goto(`/admin/content/post/${post.id}`);
  await appendTo(page, "Written before the save.", " Sent with the first save.");
  await page.keyboard.press("ControlOrMeta+s");
  await save.reached;
  await page.keyboard.type(" Typed while it was saving.");
  await expect(page.getByText("Saving", { exact: true })).toBeVisible();
  save.release();

  const whole = "Written before the save. Sent with the first save. Typed while it was saving.";
  await expect(page.getByText("Unsaved changes, kept in this browser")).toBeVisible();
  await expect(bodyOf(page)).toHaveText(whole);
  const first = await site.read(post.file);
  expect(first).toContain("Written before the save. Sent with the first save.");
  expect(first).not.toContain("Typed while it was saving.");

  await saveOnly(page);
  await expect(page.getByText(savedAt)).toBeVisible();
  expect(await site.read(post.file)).toContain(whole);

  await page.reload();
  await expect(bodyOf(page)).toHaveText(whole);
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await expect(page.getByText(/^Brought back what you wrote/)).toBeHidden();
});

test("a new post keeps what was typed while its first save was in flight", async ({ page, site }) => {
  // Whichever save comes first, the key's or the draft's own, is the one held.
  const create = await hold(page, "POST", "**/api/v1/contents");
  await page.goto("/admin/content/post/new");
  await page.getByRole("textbox", { name: "Title" }).fill("Written in one go");
  await bodyOf(page).click();
  await page.keyboard.type("First line.");
  await page.keyboard.press("ControlOrMeta+s");
  await create.reached;
  await page.keyboard.type(" Second line.");
  create.release();

  const id = await openedId(page);
  await expect(bodyOf(page)).toHaveText("First line. Second line.");
  // A draft saves the rest by itself once the typing stops.
  await expect.poll(() => site.textOf(id)).toContain("First line. Second line.");
  await expect(page.getByText(savedAt)).toBeVisible();

  await page.reload();
  await expect(bodyOf(page)).toHaveText("First line. Second line.");
});

test("a post changed on disk meanwhile merges with the edit made here", async ({ page, site }) => {
  const post = site.posts["three-paragraphs"];
  await page.goto(`/admin/content/post/${post.id}`);
  await expect(bodyOf(page)).toContainText("Charlie paragraph.");

  await site.edit(post, (text) => text.replace("Alpha paragraph.", "Alpha paragraph, changed on disk."));
  await appendTo(page, "Charlie paragraph.", " Changed in the studio.");
  await saveOnly(page);

  const conflict = page.getByRole("dialog", { name: "This changed while you were editing" });
  await expect(conflict.getByText("Different paragraphs")).toBeVisible();
  await conflict.getByRole("button", { name: "Merge both" }).click();
  await expect(conflict).toBeHidden();

  await expect(bodyOf(page)).toContainText("Alpha paragraph, changed on disk.");
  await expect(bodyOf(page)).toContainText("Charlie paragraph. Changed in the studio.");
  await expect(page.getByText("Unsaved changes, kept in this browser")).toBeVisible();
  await saveOnly(page);
  await expect(page.getByText(savedAt)).toBeVisible();

  expect(await site.read(post.file)).toContain(
    "Alpha paragraph, changed on disk.\n\nBravo paragraph.\n\nCharlie paragraph. Changed in the studio.\n",
  );
});

test.describe("with the index behind the disk", () => {
  // Without a watcher the index lags the disk until the next write through the
  // API, as it does for a moment after every change with one.
  test.use({ watch: false });

  test("a conflict compares against the file on disk", async ({ page, site }) => {
    const post = site.posts["three-paragraphs"];
    await page.goto(`/admin/content/post/${post.id}`);
    await appendTo(page, "Charlie paragraph.", " Changed in the studio.");
    await site.write(post.file, (await site.read(post.file)).replace("Alpha paragraph.", "Alpha paragraph, changed on disk."));
    await saveOnly(page);

    const conflict = page.getByRole("dialog", { name: "This changed while you were editing" });
    await expect(conflict.getByText("Different paragraphs")).toBeVisible();
    await conflict.getByRole("button", { name: "Merge both" }).click();
    await saveOnly(page);
    await expect(page.getByText(savedAt)).toBeVisible();
    expect(await site.read(post.file)).toContain("Alpha paragraph, changed on disk.");
  });
});

// The smallest PNG there is: one grey pixel.
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNoAAAAggCBd81ytgAAAABJRU5ErkJggg==",
  "base64",
);

test("a file uploaded to a post is kept beside it and published with it", async ({ page, site }) => {
  const post = site.posts.coast;
  await page.goto(`/admin/content/post/${post.id}`);
  await page.getByRole("button", { name: "Files" }).click();
  const files = page.getByRole("dialog", { name: "Files" });
  await expect(files.getByText("No files yet.")).toBeVisible();

  const chooser = page.waitForEvent("filechooser");
  await files.getByRole("button", { name: "Upload" }).click();
  await (await chooser).setFiles({ name: "harbour.png", mimeType: "image/png", buffer: png });

  await expect(files.getByText("harbour.png")).toBeVisible();
  await expect(files.getByText("1 file", { exact: true })).toBeVisible();
  const stored = await readFile(path.join(site.root, path.dirname(post.file), "harbour.png"));
  expect(stored.equals(png)).toBe(true);
  expect((await page.request.get("/posts/coast/harbour.png")).status()).toBe(200);
});

test("ctrl or cmd and b make text bold and leave the sidebar alone", async ({ page, site }) => {
  const post = site.posts["three-paragraphs"];
  await page.goto(`/admin/content/post/${post.id}`);
  // The editor folds the sidebar to its icons to make room.
  const sidebar = page.locator('[data-slot="sidebar"][data-state]');
  await expect(sidebar).toHaveAttribute("data-state", "collapsed");

  await bodyOf(page).getByText("Bravo paragraph.").click({ clickCount: 3 });
  await page.keyboard.press("ControlOrMeta+b");
  await expect(bodyOf(page).locator("strong")).toHaveText("Bravo paragraph.");
  await expect(sidebar).toHaveAttribute("data-state", "collapsed");
  await page.getByRole("textbox", { name: "Title" }).click();
  await page.keyboard.press("ControlOrMeta+b");
  await expect(sidebar).toHaveAttribute("data-state", "collapsed");

  // Away from any text, the keys still unfold it.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("ControlOrMeta+b");
  await expect(sidebar).toHaveAttribute("data-state", "expanded");
});

test("a picture whose name holds spaces is still a picture once saved", async ({ page, site }) => {
  const post = site.posts.coast;
  // What macOS and Windows name a screenshot.
  const name = "Screenshot 2026-10-08 at 12.34.56.png";
  const alt = "Screenshot 2026-10-08 at 12.34.56";
  await page.goto(`/admin/content/post/${post.id}`);
  await bodyOf(page).getByText("A day by the sea.").click();
  await page.keyboard.press("End");
  await page.getByRole("button", { name: "Add image" }).click();
  const chooser = page.waitForEvent("filechooser");
  await bodyOf(page).getByText("Click to upload").click();
  await (await chooser).setFiles({ name, mimeType: "image/png", buffer: png });
  await expect(bodyOf(page).getByRole("img", { name: alt })).toBeVisible();
  await page.keyboard.press("ControlOrMeta+s");
  await expect(page.getByText(savedAt)).toBeVisible();

  await page.reload();
  await expect(bodyOf(page).getByRole("img", { name: alt })).toBeVisible();
  expect(await site.read(post.file)).toContain(`![${alt}](<${name}>)`);
  await expect
    .poll(async () => (await page.request.get("/posts/coast/")).text())
    .toContain(`src="${encodeURI(name)}"`);
});

test("a link to a file whose name holds spaces survives an edit beside it", async ({ page, site }) => {
  const post = site.posts.coast;
  await site.edit(post, (text) => text.replace("A day by the sea.", "A day by the sea, [tides](<tide table.pdf>) and all."));
  await page.goto(`/admin/content/post/${post.id}`);
  await expect(bodyOf(page).getByRole("link", { name: "tides" })).toBeVisible();
  await appendTo(page, "and all.", " Bring a coat.");
  await page.keyboard.press("ControlOrMeta+s");
  await expect(page.getByText(savedAt)).toBeVisible();
  expect(await site.read(post.file)).toContain("A day by the sea, [tides](<tide table.pdf>) and all. Bring a coat.");
});

/** pasteText puts text on the clipboard into the editor, as a real paste does. */
async function pasteText(page: Page, text: string) {
  await page.evaluate((value) => {
    const editor = document.querySelector<HTMLElement>('[contenteditable="true"]');
    if (!editor) throw new Error("no editor to paste into");
    const data = new DataTransfer();
    data.setData("text/plain", value);
    editor.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);
}

/** pasteFile puts a file on the clipboard into the editor, as copying a file does. */
async function pasteFile(page: Page, name: string, type: string) {
  await page.evaluate(
    ({ name, type }) => {
      const editor = document.querySelector<HTMLElement>('[contenteditable="true"]');
      if (!editor) throw new Error("no editor to paste into");
      // The first bytes of an mp4 box, which is all a store needs to keep.
      const bytes = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 109, 112, 52, 50]);
      const data = new DataTransfer();
      data.items.add(new File([bytes], name, { type }));
      editor.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    },
    { name, type },
  );
}

test("a video address pasted into a sentence is put on a line of its own", async ({ page, site }) => {
  const post = site.posts.coast;
  await page.goto(`/admin/content/post/${post.id}`);
  await bodyOf(page).getByText("A day by the sea.").click();
  await page.keyboard.press("End");
  await pasteText(page, "clip.mp4");

  // The build turns a link into a player only where it stands alone, so the
  // paste becomes a paragraph of its own rather than the tail of this one.
  const alone = bodyOf(page).locator("p").filter({ has: page.getByRole("link", { name: "clip.mp4" }) });
  await expect(alone).toHaveCount(1);
  await expect(alone).toHaveText("clip.mp4");

  await page.keyboard.press("ControlOrMeta+s");
  await expect(page.getByText(savedAt)).toBeVisible();
  expect(await site.read(post.file)).toContain("A day by the sea.\n\n[clip.mp4](clip.mp4)");
});

test("a video file pasted into the body is stored beside it and linked to", async ({ page, site }) => {
  const post = site.posts.coast;
  await page.goto(`/admin/content/post/${post.id}`);
  await bodyOf(page).getByText("A day by the sea.").click();
  await page.keyboard.press("End");
  await pasteFile(page, "harbour.mp4", "video/mp4");

  const alone = bodyOf(page).locator("p").filter({ has: page.getByRole("link", { name: "harbour.mp4" }) });
  await expect(alone).toHaveCount(1);
  await expect(alone.getByRole("link")).toHaveAttribute("href", "harbour.mp4");

  await page.keyboard.press("ControlOrMeta+s");
  await expect(page.getByText(savedAt)).toBeVisible();
  expect(await site.read(post.file)).toContain("[harbour.mp4](harbour.mp4)");

  const stored = await readFile(path.join(site.root, path.dirname(post.file), "harbour.mp4"));
  expect(stored.length).toBeGreaterThan(0);
});
