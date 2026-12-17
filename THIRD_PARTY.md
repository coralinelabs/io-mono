# Third-party notices

[Apache-2.0](LICENSE) covers Io's own code. The components and data below retain their respective terms.

## Code and test data

- The HQC-5 implementation in [src/core/hqc](src/core/hqc) adapts [@webpqc/hqc 0.0.1](https://jsr.io/@webpqc/hqc@0.0.1) by Ajitomi Daisuke under the [MIT license](src/core/hqc/LICENSE). [hqc5.ts](src/core/hqc/hqc5.ts) describes the changes.
- The [HQC test vectors](test/vectors/hqc-5) come from the [HQC reference package 5.1.0](https://gitlab.com/pqc-hqc/hqc/-/tree/06567ccbad10580d78dd7863b15d23f41076d57f). Its [public domain statement](licenses/HQC-reference.txt) is separate from the TypeScript implementation's license.
- Io's [FrodoKEM implementation](src/core/frodo/frodo1344.ts) follows the [specification](https://frodokem.org/) and [Microsoft's reference implementation](https://github.com/microsoft/PQCrypto-LWEKE/tree/c7554115289771c547010c7b27e54b0fd4d6575d). The error table and [known-answer data](test/vectors/frodo-1344) come from that revision. See [Microsoft's MIT license](licenses/PQCrypto-LWEKE.txt) and [the test's notes on the extracted data](test/frodo_test.ts).

The [root](deno.lock) and [app](app/deno.lock) lockfiles pin these npm packages. The links below contain their full MIT notices.

| Package | Version | License |
| --- | --- | --- |
| @noble/ciphers | 2.0.1 | [MIT](licenses/noble-ciphers.txt) |
| @noble/curves | 2.0.1 | [MIT](licenses/noble-curves.txt) |
| @noble/hashes | 2.0.1 | [MIT](licenses/noble-hashes.txt) |
| @noble/post-quantum | 0.5.2 | [MIT](licenses/noble-post-quantum.txt) |

## Fonts and scenes

The [media manifest](media.json) pins external files by digest. Each font uses the SIL Open Font License 1.1.

- [Inter](app/fonts/LICENSE-inter.txt), copyright 2016 The Inter Project Authors.
- [JetBrains Mono](app/fonts/LICENSE-jetbrains-mono.txt), copyright 2020 The JetBrains Mono Project Authors.
- [Source Serif 4 version 4.004](https://github.com/adobe-fonts/source-serif/tree/4.004R), © 2014–2021 Adobe Systems Incorporated, with Reserved Font Name ‘Source’. Use the [full Adobe notice and license](licenses/source-serif-4.txt) with this font.

[Scene credits](site/places.ts) and [Golden Gate credits](site/io/partials/crossing.html) identify the artists, terrain providers and other sources. The adapted map files are © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright) under [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/). Keep the credits and links to the adapted data with the scenes. Artwork, recordings, names and logos have separate rights. Platform marks belong to their respective owners.

## Platform symbols

The [homepage](site/io/pages/index.html) includes simplified platform icons. [Larry Ewing created the original Tux penguin in GIMP](https://kernel.org/faq.html). Linux is a registered trademark of Linus Torvalds.

[Android is a trademark of Google LLC.](https://developer.android.com/distribute/marketing-tools/brand-guidelines) The Android robot is reproduced or modified from work created and shared by Google and used according to terms described in the [Creative Commons](https://creativecommons.org/licenses/by/3.0/) 3.0 Attribution License.

## Distribution

The Firefox and Chrome ZIPs include Io’s [Apache license](LICENSE), the bundled code notices in `licenses/`, font licenses in `fonts/` and scene credits in `places/credits.html`. When distributing other builds, include the licenses and notices for the code, fonts and media they contain.

The installer and [harness recipes](harness) fetch additional software separately. See the [installer template](deploy/relay-cf/install.sh.in) and [virtual machine downloads](tools/vm.pins) for sources. The respective upstream terms apply to those downloads. The bundled DeepSeek Harness recipes fetch a [pinned subset](docs/supply-chain.md#what-the-bundled-dsh-recipes-install) from npm and adjust local package manifests and plugin lists.

Native Windows workspace installation is unsupported. The [PowerShell entry point](deploy/install-windows.ps1) exits without downloading or installing anything.
