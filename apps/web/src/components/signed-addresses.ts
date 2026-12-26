import { el, text } from "../lib/dom.ts";
import { signedAddress, webAddresses } from "../model/address.ts";

/** The exact addresses that a signature covers. A link shows only its label and host. */
export function signedAddressList(body: unknown): HTMLElement | null {
  const addresses = webAddresses(body);
  if (!addresses.length) return null;
  return el(
    "p",
    { class: "meta signed-addresses" },
    text("Exact web addresses in this record: "),
    ...addresses.flatMap((address, index) => [
      text(index ? " · " : ""),
      el("bdi", { text: address }),
    ]),
  );
}
/** Show the signed form of a typed address when the author leaves its field. */
export function showSignedAddress(
  input: HTMLInputElement | HTMLTextAreaElement,
  convert: (typed: string) => string = (typed) => signedAddress(typed) ?? typed,
) {
  input.addEventListener("change", () => {
    const signed = convert(input.value);
    if (signed === input.value) return;
    input.value = signed;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
