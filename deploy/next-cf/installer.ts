// The release builder passes the validated deployment domain. Keep all workspace
// traffic and signing inputs on the original relay, including after an update.
const [file, domain] = Deno.args;
if (!/^[a-z0-9.-]+$/.test(domain)) throw new Error("Missing service domain");
const template = await Deno.readTextFile(file);
const needle = 'PACKAGE_URL="$RELAY/io/$IO_SHA256.tgz?name=$NAME"';
if (template.split(needle).length !== 2) throw new Error("Expected one package download in the installer");
const source = `[ "$RELAY" = "https://${domain}/relay" ] || { say "This workspace belongs to a different Io service. Nothing was changed."; exit 1; }
PACKAGE_URL="https://next.${domain}/host/io/$IO_SHA256.tgz?name=$NAME"`;
await Deno.writeTextFile(file, template.replace(needle, () => source));
