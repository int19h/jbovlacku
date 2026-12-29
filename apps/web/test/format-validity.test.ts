/** The forms show the exact version 1 text that they sign, and they queue nothing that the core refuses. */
import { expect, test, type Page } from "@playwright/test";
import {
  PASSPHRASE,
  acceptFirstSignature,
  corePath,
  createIdentity,
  openWord,
} from "./helpers.ts";
import { richNodes, setRichNodes, typeRichText } from "./rich-helpers.ts";

const RULE =
  "It must start with https:// and name a host. It cannot hold a user name or password.";
const SCREENS = [
  { name: "phone", viewport: { width: 390, height: 844 }, vowel: "a" },
  { name: "desktop", viewport: { width: 1280, height: 800 }, vowel: "e" },
];

async function outbox(page: Page): Promise<any[]> {
  return page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    return (await new LocalStore().list("outbox"))
      .sort((a: any, b: any) => a.signedAt - b.signedAt || a.order - b.order)
      .map((item: any) => ({
        state: item.peers.self.state,
        ...JSON.parse(item.transport),
      }));
  });
}
/** Every queued record has the bytes that the server admits. */
async function accepted(page: Page, count: number) {
  await expect
    .poll(async () => (await outbox(page)).map(({ state }) => state))
    .toEqual(Array(count).fill("accepted"));
  return outbox(page);
}
const publish = (page: Page) =>
  page.locator("aside").getByRole("button", { name: "Publish", exact: true });
/** Save a screenshot if a run asks for one. */
async function picture(page: Page, name: string) {
  const directory = process.env.JVC_SCREENSHOTS;
  if (directory)
    await page.screenshot({
      path: `${directory}/${test.info().project.name}-${name}.png`,
      fullPage: true,
    });
}

test("the core composes the word in an address, and the browser never does", async ({
  page,
}) => {
  await page.addInitScript(() => {
    String.prototype.normalize = () => {
      throw new Error("The browser normalized a string.");
    };
  });
  // Unicode 16.0.0 composes this pair. Earlier browser tables do not.
  const request = page.waitForRequest((sent) =>
    new URL(sent.url()).pathname.includes("/words/jvw1"),
  );
  await page.goto(`/word/${encodeURIComponent("\u{105d2}\u0307")}`);
  expect(decodeURIComponent(new URL((await request).url()).pathname)).toMatch(
    /\/words\/jvw1:9ecffc77e7c92b4944b4e92b8987b9c1f026e6adb3843814b9dd64a377169779$/,
  );
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("\u{105c9}");
  // The page does not trim an address, so this one names no word.
  await page.goto(`/word/${encodeURIComponent(" bangu")}`);
  await expect(page.locator("main")).toContainText(
    "This link does not name a word.",
  );
});

for (const { name, viewport, vowel } of SCREENS)
  test.describe(`on a ${name} screen`, () => {
    test.use({ viewport });

    test("a definition signs each converted address and prepared spelling that its preview shows", async ({
      page,
    }) => {
      await createIdentity(page);
      await page.getByRole("link", { name: "Add a word" }).click();
      await page.getByRole("link", { name: "Skip to the full editor" }).click();
      await page.getByLabel("Headword").fill(`\u3000brod${vowel} `);
      await page.getByLabel("Type", { exact: true }).selectOption("gismu");
      const definition = page.getByRole("textbox", { name: "Definition text" });
      await typeRichText(definition, "① is a test word ");
      const tools = page.getByRole("toolbar", {
        name: "Definition text formatting",
        exact: true,
      });
      const open = () =>
        tools.getByRole("button", { name: "Web link", exact: true }).click();
      const dialog = page.getByRole("dialog", {
        name: "Web link",
        exact: true,
      });
      const address = dialog.getByLabel("HTTPS address", { exact: true });
      const insert = dialog.getByRole("button", {
        name: "Insert",
        exact: true,
      });
      await open();
      // The dialog refuses an address that needs a removal, and it keeps the text.
      for (const refused of ["https://user:pass@e.example/", "https://e:0"]) {
        await address.fill(refused);
        await insert.click();
        await expect(dialog.getByRole("status")).toHaveText(
          `Enter an HTTPS address. ${RULE}`,
        );
        await expect(address).toHaveValue(refused);
      }
      await address.fill("HTTPS://e.example/a b?q=[1]");
      await dialog.getByLabel("Link label", { exact: true }).fill("the page");
      await insert.click();
      expect((await richNodes(definition)).flat()).toContainEqual({
        url: "https://e.example/a%20b?q=%5B1%5D",
        label: "the page",
      });
      await page.getByRole("button", { name: "+ Add a place" }).click();
      await page.getByLabel("Kind of thing for place 1").selectOption("custom");
      const tags = page.getByLabel("Tags for alternative 1");
      await tags.fill("number\nhttps:e.example/𐀀\nhttps://e.example/\ue000");
      await tags.blur();
      await expect(tags).toHaveValue(
        "number\nhttps://e.example/%F0%90%80%80\nhttps://e.example/%EE%80%80",
      );
      await page.getByRole("button", { name: "Approve the numbering" }).click();
      await page.getByRole("button", { name: "Add a source" }).click();
      await page.getByLabel("Source 1 label").fill("Test source");
      const source = page.getByLabel("Source 1 link");
      await source.fill("https:\\\\e.example\\s");
      await source.blur();
      await expect(source).toHaveValue("https://e.example/s");
      await page.getByRole("button", { name: "Add a rafsi claim" }).click();
      await page.getByLabel("Rafsi 1", { exact: true }).fill(` b${vowel}d `);
      await setRichNodes(
        page.getByLabel("Rationale for rafsi 1", { exact: true }),
        [["see ", { url: "https://e.example/%", label: "rules" }]],
      );
      await page.getByRole("button", { name: "Review" }).click();
      const shown = [
        "https://e.example/a%20b?q=%5B1%5D",
        "https://e.example/%EE%80%80",
        "https://e.example/%F0%90%80%80",
        "https://e.example/s",
        "https://e.example/%25",
      ];
      await expect(page.locator(".signed-addresses bdi")).toHaveText(shown);
      await expect(page.locator("main")).toContainText(`brod${vowel}`);
      await picture(page, `${name}-definition-preview`);
      await publish(page).click();
      await acceptFirstSignature(page);
      await expect(page).toHaveTitle(`brod${vowel} · jbovlacku`);
      const [signed, , claim] = await accepted(page, 4);
      expect(signed.body.word.spelling).toBe(`brod${vowel}`);
      expect(signed.body.text.flat()).toContainEqual({
        url: shown[0],
        label: "the page",
      });
      expect(
        signed.body.frame.places[0].type_hints[0].alternatives[0].tags,
      ).toEqual([shown[1], shown[2], "number"]);
      expect(signed.body.sources).toEqual([
        { label: "Test source", url: shown[3] },
      ]);
      expect(claim.body.word.spelling).toBe(`brod${vowel}`);
      expect(claim.body.rafsi).toBe(`b${vowel}d`);
      expect(claim.body.rationale).toEqual([
        ["see ", { url: shown[4], label: "rules" }],
      ]);
    });

    test("a restored draft with refused text names each field and queues nothing", async ({
      page,
    }) => {
      await createIdentity(page);
      const restore = (spelling: string, repaired: boolean) =>
        page.evaluate(
          async ({ spelling, repaired }) => {
            const { LocalStore } = await import(String("/src/data/store.ts"));
            const { newDraft, newPlace } = await import(
              String("/src/model/draft.ts")
            );
            const link = (url: string) => [["see ", { url, label: "page" }]];
            const url = (bad: string) =>
              repaired ? "https://e.example/" : bad;
            await new LocalStore().put(
              "drafts",
              "current",
              newDraft({
                spelling,
                kind: "gismu",
                meaning: "A disposable test meaning.",
                text: link(url("https://user@e.example/")),
                numberingApproved: true,
                frameMode: "fixed",
                places: [
                  {
                    ...newPlace(1),
                    kind: "custom",
                    hint: {
                      alternatives: [
                        {
                          tags: [url("https://e.example:0/")],
                          abstractor: null,
                          relation_arity: null,
                        },
                      ],
                      note: [],
                    },
                  },
                ],
                sources: [
                  {
                    label: "s",
                    url: url("http://e.example/"),
                    event: null,
                    locator: null,
                  },
                ],
                rafsiClaims: [
                  { rafsi: repaired ? "bid" : "b\u0378d", rationale: "" },
                  {
                    rafsi: "bod",
                    rationale: link(url("https://e_x.example/")),
                  },
                ],
                step: 5,
              }),
            );
          },
          { spelling, repaired },
        );
      await restore("a\u1add\u0307", false);
      await page.goto("/new/publish");
      const main = page.locator("main");
      for (const message of [
        "The spelling is not a valid word: U+1ADD is not an assigned character",
        `"https://user@e.example/", which is not a valid address. ${RULE}`,
        'uses the tag "https://e.example:0/"',
        `Source link "http://e.example/" is not a valid address. ${RULE}`,
        "Rafsi claim 1 has an invalid spelling: U+0378 is not an assigned character",
        `Rafsi claim 2's rationale links "https://e_x.example/", which is not a valid address. ${RULE}`,
      ])
        await expect(main).toContainText(message);
      await expect(page.getByText(/problems block signing/)).toBeVisible();
      await expect(publish(page)).toBeDisabled();
      await picture(page, `${name}-definition-refused`);
      expect(await outbox(page)).toEqual([]);
      // The same draft with valid text has no refused field.
      await restore(`brid${vowel}`, true);
      await page.reload();
      await expect(publish(page)).toBeEnabled();
      await expect(page.getByText(/block signing/)).toHaveCount(0);
      expect(await outbox(page)).toEqual([]);
    });

    test("a profile previews and signs its converted links, and a refused link queues nothing", async ({
      page,
    }) => {
      await createIdentity(page);
      await page.getByRole("link", { name: "Edit public profile" }).click();
      const editor = page.getByRole("region", { name: "Edit public profile" });
      const links = editor.getByLabel("Links", { exact: true });
      const preview = page.getByRole("region", { name: "Profile preview" });
      const show = editor.getByRole("button", {
        name: "Preview the signed claim",
      });
      await editor.getByLabel("Name", { exact: true }).fill(" Test e\u0301r ");
      await links.fill("https://user:pass@e.example/\nhttps://e.example");
      await show.click();
      await expect(editor).toContainText(
        `"https://user:pass@e.example/" is not an absolute HTTPS address. ${RULE}`,
      );
      await expect(preview).toHaveCount(0);
      await expect(links).toHaveValue(
        "https://user:pass@e.example/\nhttps://e.example",
      );
      expect(await outbox(page)).toEqual([]);
      await links.fill("HTTPS://é.example/ü\nhttps://e.example");
      await setRichNodes(editor.getByLabel("Biography", { exact: true }), [
        ["at ", { url: "https:e.example/bio", label: "home" }],
      ]);
      await show.click();
      const signed = ["https://xn--9ca.example/%C3%BC", "https://e.example"];
      await expect(links).toHaveValue(signed.join("\n"));
      for (const link of signed)
        await expect(
          preview.getByRole("link", { name: link, exact: true }),
        ).toHaveAttribute("href", link);
      await expect(preview.locator(".signed-addresses bdi")).toHaveText([
        "https://e.example/bio",
      ]);
      await picture(page, `${name}-profile-preview`);
      await preview
        .getByRole("button", { name: "Sign and publish the profile" })
        .click();
      await acceptFirstSignature(page);
      const [profile] = await accepted(page, 1);
      expect(profile.body).toEqual({
        name: "Test ér",
        bio: [["at ", { url: "https://e.example/bio", label: "home" }]],
        links: signed,
      });
    });

    test("a standalone rafsi claim signs prepared text and names a refused rafsi", async ({
      page,
    }) => {
      await createIdentity(page);
      await openWord(page, "vlacku");
      await page.getByRole("link", { name: "claim one" }).click();
      const spelling = page.getByLabel("Rafsi spelling");
      const check = page.getByRole("button", {
        name: "Check claims and preview",
      });
      const sign = page.getByRole("button", {
        name: "Sign and publish the claim",
      });
      const status = page.locator("#app > [role=status]");
      for (const [typed, reason] of [
        ["a\u1add\u0307", "The rafsi has an invalid spelling: U+1ADD"],
        ["a\ufdd0", "The rafsi has an invalid spelling: U+FDD0"],
        ["v\u00e1l", "The rafsi requires a spelling without acute accents."],
        ["a".repeat(65), "The rafsi exceeds 64 bytes."],
      ]) {
        await spelling.fill(typed);
        await check.click();
        await expect(status).toContainText(reason);
        await expect(sign).toHaveCount(0);
      }
      const rafsi = `v${vowel}'${vowel}`;
      await spelling.fill(`\u2003${rafsi}\u0085`);
      const rationale = page.getByLabel("Rationale", { exact: true });
      await setRichNodes(rationale, [
        ["see ", { url: "https://user@e.example/", label: "rules" }],
      ]);
      await check.click();
      await expect(status).toContainText(
        `The rationale links "https://user@e.example/", which is not a valid address. ${RULE}`,
      );
      await expect(sign).toHaveCount(0);
      expect(await outbox(page)).toEqual([]);
      await setRichNodes(rationale, [
        ["see ", { url: "https:e.example/r s", label: "rules" }],
      ]);
      await check.click();
      await expect(page.locator(".signed-addresses bdi")).toHaveText([
        "https://e.example/r%20s",
      ]);
      await picture(page, `${name}-rafsi-preview`);
      await sign.click();
      await acceptFirstSignature(page);
      const [claim] = await accepted(page, 2);
      expect(claim.body.rafsi).toBe(rafsi);
      expect(claim.body.rationale).toEqual([
        ["see ", { url: "https://e.example/r%20s", label: "rules" }],
      ]);
    });

    test("a revision keeps a spelling and an address that the format permits", async ({
      page,
    }) => {
      await createIdentity(page);
      const parent = await page.evaluate(
        async ({ corePath, spelling }) => {
          const core = await import(corePath);
          await core.initializeCore();
          const { postEvent } = await import(String("/src/data/api.ts"));
          const word = { language: "jbo", spelling };
          const event = core.createEvent(
            crypto.getRandomValues(new Uint8Array(32)),
            [],
            "5".repeat(32),
            {
              kind: "definition.publish",
              word: core.wordId(word),
              language: "en",
              parents: [],
              origin: "native",
            },
            {
              word,
              language: "en",
              text: [
                ["a test, see ", { url: "https://E.example", label: "e" }],
              ],
              classification: { kind: "other" },
              sources: [{ label: "s", url: "https://E.example:443/%7e" }],
              license: {
                expression: "CC0-1.0",
                url: "https://creativecommons.org/publicdomain/zero/1.0/",
              },
            },
          );
          const receipt = await postEvent(
            JSON.stringify({ envelope: event.envelope, body: event.body }),
          );
          return { ...event, admission: receipt.admission };
        },
        { corePath, spelling: `\ufeffbrun${vowel}` },
      );
      expect(parent.admission).toBe("accepted");
      await page.goto(
        `/new/editor?revise=${encodeURIComponent(parent.envelope.id)}`,
      );
      await expect(page.locator("main")).toContainText(
        "This draft copies every field of the parent definition.",
      );
      await page.getByLabel("Label 1", { exact: true }).fill("revised");
      await page.getByRole("button", { name: "Review" }).click();
      await publish(page).click();
      const unlock = page.getByRole("dialog", { name: "Unlock your key" });
      await unlock.getByLabel("Passphrase").fill(PASSPHRASE);
      await unlock.getByRole("button", { name: "Unlock" }).click();
      await acceptFirstSignature(page);
      const [revision] = await accepted(page, 2);
      const { labels, ...rest } = revision.body;
      expect(labels).toEqual(["revised"]);
      expect(rest).toEqual(parent.body);
      expect(revision.envelope.header.action.word).toBe(
        parent.envelope.header.action.word,
      );
      expect(revision.envelope.header.action.parents).toEqual([
        parent.envelope.id,
      ]);
    });
  });
