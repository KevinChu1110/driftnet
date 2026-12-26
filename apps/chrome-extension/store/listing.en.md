# Chrome Web Store listing (English)

The text the store shows: paste changes into the Developer Dashboard by hand (the live listing does not update from this file).
The store also shows this English text for Simplified Chinese, Japanese, Spanish and Korean: paste it there too.

## Name
driftnet

## Short description (max 132)
Save pages to the driftnet iPhone app, or send posts (text, comments, links) from Threads, X and Instagram to your own server.

(This is the manifest `description`, 126 characters, so it is already the store summary.)

## Category
Productivity

## Detailed description

Save what you find in Chrome to driftnet. Use it with the iPhone and iPad app, with your own driftnet server, or with both.

With the app (needs driftnet 1.2 or later on an iPhone or iPad):
- In the app, open Settings and tap Connect Chrome. Enter the code in this extension's settings, once.
- Click the toolbar button, or right-click a link. The page's address and title are encrypted in your browser and are in your collection the next time you open the app. The page's text is not read or sent.
- What you send passes through driftnet's server, which cannot read it. It works on every plan, including the free one.

With your own server (free, open source, runs on your computer): https://kevinchu1110.github.io/driftnet/
- The desktop app for Mac (Apple chip), Windows or Linux, no terminal needed:
  https://github.com/KevinChu1110/driftnet/blob/main/docs/desktop.md
- With Node.js 22.19 or newer, run `npx driftnet` in a terminal and keep that window open while you use it.
  Step by step: https://github.com/KevinChu1110/driftnet/blob/main/README.md#-quick-start

What your own server gets:

driftnet catches the links you find while scrolling and turns them into a searchable catalogue
that you and your AI agents own. This extension is the "send" button for the browser.

Many pages show nothing to an anonymous fetch: a Facebook photo post, a Threads reply, an
Instagram reel whose real link hides in the comments. To your own server, the extension sends what YOU see, while
logged in:

- Expands "See more" and opens the comments when the post only says "link in the comments".
- Threads: the post, its author, quoted posts, up to 20 replies, and the links in them.
- X / Twitter: the tweet with t.co short links turned back into their real targets, the quoted
  tweet, the card link, and the author's own thread.
- Instagram: the caption, author, first comments and the links in them.
- Removes redirect wrappers (l.facebook.com, l.instagram.com, l.threads.net, Google) so the
  catalogue gets the real address.

Three ways to send: the toolbar button (the page), right-click a link (that link with the post
around it), right-click a selection (that text, with the page's address, title and links).
The app gets only the address, and the page's title where there is one.

Private by design: the extension acts on a tab only when you click. It sends only to the app you
connected, to the server address you set (by default your own computer, localhost:8787), or to
both. It has no analytics, no account and no tracking.

Source code (MIT licensed): https://github.com/KevinChu1110/driftnet

## Single purpose
Save the web page, link or text selection the user chooses to the user's own driftnet collection,
in the driftnet app or on their own driftnet server.

## Permission justifications

| Permission | Why it is needed |
|---|---|
| `activeTab` | Lets the extension read the tab the user clicked on, only at the moment of the click (toolbar button or right-click menu), without any broad access to sites. |
| `scripting` | Runs the page reader in that tab after the user's click: it expands "See more", opens the comments and extracts text and links. |
| `contextMenus` | Adds the right-click entries "Send link / selection / this page to driftnet". |
| `storage` | Keeps the user's settings (server address, optional token, and the key and token of a connected app) on their computer, and the last send result for the popup. |
| Host access `http://localhost/*`, `http://127.0.0.1/*` | Sending the page to the default driftnet server running on the user's own computer. |
| Optional host access (`https://*/*`, `http://*/*`) | Never granted automatically. When the user connects the driftnet app, the settings page asks for `https://api.driftnetapp.com` only, to send it encrypted links. If the user points the extension at a remote driftnet server, it asks for that single address only. |

Remote code: none. All code is in the package.

## Data usage disclosure (Privacy practices tab)

Collected data types, tick only:
- **Website content**: the address and title of the page or link the user sends (and, to their own server only, its text and links).
- **Web history**: with the app connected, the address and title of each page the user chooses to send pass through driftnet's server, with the time. They are encrypted end to end, but Chrome's policy counts sending as handling and has no exception for encrypted data. Nothing is recorded from pages the user does not send.
- **Authentication information**: a random token that can only add links to the connected app is sent to driftnet's server. A token for the user's own server is sent only to that server. No website passwords or cookies.
- **Location**: the dashboard names the IP address as an example of this type. With the app connected, driftnet's server sees the connection's IP address and keeps it only as a hash, for 48 hours or a little longer, to limit abuse; the hosting provider keeps connection logs. It is never used to work out where someone is.

Not ticked: personally identifiable information, health, financial, personal communications and user
activity.

Sources: [User data FAQ](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq)
("handle" includes transmitting; web browsing activity includes the URLs a user interacts with) and
[Fill out the privacy fields](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy).

Certifications (all three):
- I do not sell or transfer user data to third parties, outside of the approved use cases.
- I do not use or transfer user data for purposes unrelated to the item's single purpose.
- I do not use or transfer user data to determine creditworthiness or for lending purposes.

Plain-language answers:
- What is collected? For the app: the address and title of the page, or the address of the link, the user
  sends. For the user's own server: the page text, title, address and links of the single tab the user
  clicks on (including any comments or replies visible on that page).
- When? Only at the user's click on the toolbar button or the right-click menu.
- Sent to? Only where the user set it: their own driftnet server, the driftnet app, or both. Links for
  the app pass through the developer's server encrypted. The developer cannot read them, and sees when
  a link was sent and the connection's IP address. They are deleted when the app takes them in, or after 90 days.
- Analytics / telemetry / ads? None.

Privacy policy URL:
https://github.com/KevinChu1110/driftnet/blob/main/apps/chrome-extension/store/PRIVACY.md

## Homepage / support
https://github.com/KevinChu1110/driftnet , issues: https://github.com/KevinChu1110/driftnet/issues

## Pictures
- Screenshots 1280x800: `screenshots/en/1.png`, `2.png`, `3.png`
- Small promo tile 440x280: `promo/en.png`
- Icon 128x128: `../icons/128.png`

Regenerate with `store/render.mjs` (see the header of that file).
