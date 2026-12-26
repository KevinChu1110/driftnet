# driftnet Chrome extension: privacy policy

_Last updated: when version with the app connection is published (draft)_

The driftnet extension sends the page you select to the **driftnet server you configure**.
That server may be local or operated by someone else, depending on your settings.

## What the extension reads

- **The text, title, address and links of the tab you click on**, and only at the moment you
  click the toolbar button or use the right-click menu ("Send this page / link / selection to
  driftnet"). That includes any comments or replies visible on the page. To read them it may click
  "See more" and the button that opens the comments, on any site, and "View replies" on Threads.
  At most 15,000 characters of text and 50 links are sent.
- **Your settings**: the server address and an optional access token, stored in the browser's
  local extension storage on your computer.

The extension does not read tabs in the background, does not watch your browsing, and does not
read pages you did not ask it to send.

## Where the data goes

What was read is sent, in one request, to the server address you entered in the extension's
settings (by default `http://localhost:8787`, a driftnet server running on your own computer).
What that server does with the data (including optional model processing) depends on its
configuration and operator. The self-hosted software's behavior is described in the
[driftnet README](https://github.com/KevinChu1110/driftnet#readme).

Servers other than loopback require an `https://` address. The extension asks your permission
for an address not already granted before connecting.

## If you connect the driftnet app

Entering a code from the driftnet app on an iPhone or iPad sends your links there instead. Only
the **address and title** of the page or link you choose are sent; the page's text is not read.
They are encrypted in the browser with a key only this browser and that device have, and pass
through driftnet's server, which cannot read them and keeps them until the app takes them in
(90 days at most). The server sees when a link was sent and from which connection. The key and an
add-only token are stored in the browser's local extension storage.

## What we do not do

- No analytics, telemetry, crash reporting or advertising.
- The extension itself has no account; a configured server may have its own access controls.
- No selling or sharing of data, no use of data for purposes unrelated to the extension's single
  purpose, no creditworthiness or lending use.
- No remote code: every script runs from the package you installed.

## Your control

Remove the extension to remove its stored settings. Items sent to your server are managed in
your driftnet catalogue, which you can delete from at any time.

## Contact

Questions or concerns: open an issue at <https://github.com/KevinChu1110/driftnet/issues>.
