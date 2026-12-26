# driftnet Chrome extension: privacy policy

_Last updated: 2026-12-26_

The driftnet extension sends the page or link you choose to the **driftnet app you connected**, to the
**driftnet server you configure**, or to both. That server may be on your own computer or operated by
someone else, depending on your settings.

## What the extension reads

**For the app**: the address and title of the page you send, or the address of the link you
right-click. The page's text is not read. If you select text and send it, the app gets the page it is on.

**For a server you configured**: the text, title, address and links of the tab you click on. That
includes any comments or replies visible on the page. To read them it may click "See more" and the
button that opens the comments, on any site, and "View replies" on Threads. At most 15,000 characters
of text and 50 links are sent.

Both happen only at the moment you click the toolbar button or use the right-click menu ("Send this
page / link / selection to driftnet"). The extension does not read tabs in the background, does not
watch your browsing, and does not read pages you did not ask it to send.

**Your settings** are stored in the browser's local extension storage on your computer: the server
address, an optional access token for that server, and, if you connected the app, the encryption key and a
token that can only add links.

## Where the data goes

### The driftnet app

The address and title are encrypted in your browser with a key that only this browser and your iPhone or
iPad have. They pass through driftnet's server, `api.driftnetapp.com`, which cannot read them. The
server deletes each one when the app takes it in, and after 90 days at most.

The server does see when a link was sent, which connected browser and account it belongs to, and the IP address
of the connection. driftnet stores the IP address only as a hash, for 48 hours or a little longer, to limit abuse; our hosting
provider keeps connection logs for operations and security. When you connect, the extension asks your
permission for this one address. The app itself is covered by the
[driftnet privacy policy](https://driftnetapp.com/en/privacy/).

### Your own server

What was read is sent, in one request, to the server address in the extension's settings (by default
`http://localhost:8787`, a driftnet server running on your own computer). What that server does with the
data (including optional model processing) depends on its configuration and operator. The self-hosted
software's behavior is described in the [driftnet README](https://github.com/KevinChu1110/driftnet#readme).

Servers other than loopback require an `https://` address. The extension asks your permission
for an address not already granted before connecting.

## What we do not do

- No analytics, telemetry, crash reporting or advertising.
- The extension itself has no account. The app has one, and a configured server may have its own access controls.
- No selling or sharing of data, no use of data for purposes unrelated to the extension's single
  purpose, no creditworthiness or lending use.
- No remote code: every script runs from the package you installed.

## Your control

Remove the extension to remove its stored settings. To stop a browser from sending to the app, remove it
in the app under Settings; links still waiting on the server are deleted with it. Items sent to your server
are managed in your driftnet catalogue, which you can delete from at any time.

## Contact

Questions or concerns: open an issue at <https://github.com/KevinChu1110/driftnet/issues>.
