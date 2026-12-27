# AI Video Pipeline: Chrome extension

ChatGPT makes the image, Dola animates it. The extension runs inside your own Chrome profile, so it uses the ChatGPT and Dola accounts you're already logged into.

## Install (once per Chrome profile)

1. Open `chrome://extensions` in the Chrome profile you want to use (XFade Creator 1, 2…).
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick this `extension` folder.
4. Pin it: click the puzzle-piece icon in the toolbar, then the pin next to **AI Video Pipeline**.

Chrome runs the extension straight from this folder, so keep the folder where it is. If you edit any file, press the ↻ reload button on the extension's card in `chrome://extensions`.

## Use

1. Make sure you're logged in to **chatgpt.com** and **dola.com** in that profile.
2. Click the extension's icon. The control panel opens in Chrome's side panel, docked to the right edge of the browser window. It stays open while you switch tabs. Drag its left edge to make it wider (wide enough and the scenes show as a table). Click the icon again to close it.
   - **Keep the side panel open while a run is going.** Closing it stops the run. Scenes already sent to Dola are kept, so pressing **Start** again later downloads them.
3. Add scenes on the **Scenes** tab: **+ Add scene** and type the prompts, or **Import CSV** with the columns `name, image_prompt, animate_prompt` and, if you like, `seconds`. "Prompt A" and "Prompt B" also work as column names, and a tab-separated paste from Google Sheets works too.
   - Click a scene's image box to use your own picture instead of ChatGPT.
   - **Video length** and **Ratio**, just above the scenes, set the default for every scene (8 seconds and 9:16 to start). They're the same boxes as in Settings.
   - **Sec** sets one scene's own length. Leave it empty to use the default.
   - Under each scene's status the panel shows where it was made: **ChatGPT chat** (a link to the chat the image came from) and **Dola: account name · length** (a link to the video's page on Dola). **Export CSV** includes them too.
4. Pick the mode (Images + videos / Images only / Videos only) and press **Start**.

It opens its own ChatGPT tab and Dola tab in the same window and switches between them. A small box in the bottom-right corner of those tabs shows what it's doing. Don't type in those tabs while it runs. The panel's bottom line always shows the latest step, and the **Log** tab has the full history.

Files are saved to **Downloads/AI Video Pipeline/** as `scene_01_image.png` and `scene_01_video.mp4` (you can change the folder in Settings).

### ChatGPT setup: a reference image first (optional)

Open **ChatGPT setup** at the top of the Scenes tab:
1. Click **+ Add reference image** and pick your character sheet (you can add more than one image).
2. Write **Prompt 1**. It is sent together with the image(s), for example your character and style rules.
3. Click **+ Add another prompt** for each further instruction. Each one is sent only after ChatGPT has answered the one before.
4. Tick the box at the top so the setup is on.

On **Start**, the tool opens a new ChatGPT chat, sends the setup and waits for every answer. Then it makes every scene's image in that same chat, so ChatGPT keeps your reference image in mind. The next **Start** keeps using that chat as long as you don't change the setup. Change it and the setup runs again in a new chat. **Run setup now** starts a new setup chat right away, so you can check ChatGPT's answers first. With the box unticked, each image gets a new chat as before.

### When it needs you

If ChatGPT asks a question instead of drawing, you're logged out, or a button can't be found, it pauses. A yellow box appears on the tab and on the control page, and you get a Windows notification. Fix it in the tab, then press **Continue**, **Skip scene** or **Stop**.

### Several Dola videos at once

The tool sends each video to Dola and moves straight on to the next one, without waiting for it to finish, so several animate at the same time. Those scenes show **On Dola**. When it has sent everything (or every account is busy), it goes back to each video's Dola page and downloads the ones that are finished. If a video was made on another saved account, it switches to that account first, downloads it, and switches on again.

- If Dola says an account already has as many videos running as it allows, the tool sends the next video from another saved account. If they're all busy, it downloads finished videos until one frees up.
- **Videos at once per account** (Settings) caps it yourself. Leave it empty to go until Dola says no.
- Pressing **Stop** keeps the **On Dola** scenes. Press **Start** again later and it downloads them instead of making them again.
- To go back to one video at a time, untick **Send videos without waiting** in Settings.

### Other options

- **Overlap**: while Dola works on one scene, ChatGPT starts on the next scene's image.
- **↺** on a scene makes it again. Starting again only runs scenes that aren't done yet.
- **Settings**: Dola aspect ratio (Auto, 9:16, 16:9, 1:1, 3:4, 4:3, 21:9; default 9:16), video length in seconds (4 to 15, default 8), timeouts, and the text placed before every image prompt.
- **Video length on Dola:** the tool opens **New Chat → Create Videos** first, where Dola can offer a length slider, and uses **AI Creation** if that button isn't there. It picks the closest length Dola offers and checks it again just before Send, with the image and prompt in place. If it can't confirm the length, it asks you before sending.
- **Saved videos:** a download only counts when the file really is a video. If the direct link returns something else, the tool tries the video in the page, then Dola's own download button.
- **Declined prompts:** when Dola refuses a prompt, the scene shows **Failed** with Dola's message and the other scenes go on.

## Dola accounts and credits

Save your Dola accounts on the **Dola accounts** tab and the tool tracks each one: videos and credits used today, totals, and the balance Dola shows. When Dola says an account is out of credits, the tool marks it **Out**, switches to the next saved account that still has credits, and tries that scene again.

How it notices the limit:
- After pressing Send it watches Dola's answer for up to 30 seconds, until Dola shows the video started. A "limit reached" / "used up" / "insufficient credits" reply in that time counts as out of credits.
- Before the next video goes to the same account, it looks once more at that account's videos still on Dola, in case Dola said "limit reached" there later.
- Once a video's cost has been measured (the balance before and after), an account whose balance is lower than that cost is treated as out before anything is sent. Every switch, video and "out of credits" is written to the **Usage log**, which you can export as a CSV.

**Saving your accounts (once), the quickest way:** if your accounts are already in Dola's own account menu (click your name at the bottom left of Dola; more are under **More Accounts**), click **Add accounts from Dola** on the panel's **Dola accounts** tab. The panel lists the accounts from Dola's menu. Tick them and click **Add selected**. The tool switches to each one once with Dola's own menu to check it, then goes back. From then on it switches accounts with Dola's menu, the same way you would.

**Google accounts that aren't in Dola's menu yet:**

1. Make sure your Google accounts are signed in to this Chrome profile (they're listed when you click your picture on google.com).
2. On the panel's **Dola accounts** tab, click **Add Google accounts**. Google's list of accounts appears in the panel. Tick the ones to use and click **Add selected**.
3. The tool logs in to Dola with each one ("Continue with Google", then it clicks the account) and saves it, with the name Dola shows.

It never types a password or code. If Google asks for one (a password, a "Verify it's you" security code, a CAPTCHA…), the tool skips that account and carries on with the others. Skipped accounts are listed in a **Need you** box on the Dola accounts tab, with what Google wants. For each one, sign in to that Google account yourself in this Chrome (on google.com, click your picture → Add another account) and finish Google's check there, then click **Add Google accounts** again.

**Or one by one:**

1. Log in to your first Dola account on dola.com in this Chrome profile.
2. On the panel's **Dola accounts** tab, click **Save current Dola login** and name it (for example XFade Creator 1).
3. Click **Add another account**. Dola's own login box opens (its **Add Account**). Log in to the next account there.
4. Go back to the panel and click **Add accounts from Dola**. Repeat for each account.

The tab shows which account Dola is logged in as right now, with the name Dola shows for it (for example "Dola shows XFade Creator 23"). To find out, the tool asks an open dola.com tab, the same way Dola's own page checks who's logged in, so keep a Dola tab open (during a run it opens one itself). After every switch it checks with Dola that the saved login really worked. If Dola doesn't accept it, that account is marked **Log in again**.

**When Dola logs an account out:**

- Each account remembers its Google account (shown under its name; change it with **Google…**). If the saved login stops working, the tool logs back in with "Continue with Google" by itself. Turn this off with **Log back in with the account's Google account** under the table.
- If Dola logs an account out with a **"high demand"** message, the tool leaves that account alone for a while (15 minutes by default, set under the table) and carries on with your other accounts. Then it logs back in and downloads the videos still waiting on it.
- If logging back in hits a Google security check during a run, that account is skipped too: the run carries on with your other accounts, its unfinished videos stay on Dola, and the **Need you** box says what to do. Once it's fixed, press **Start** again to download them.
- **Check all accounts** logs in to every saved account once and lists which ones work, then goes back to the account you were on.

**Good to know:**

- Switching swaps the saved Dola login in this browser, so you don't type passwords. The saved logins stay in this Chrome profile only.
- **Don't press Log Out inside Dola** for a saved account: that removes it from Dola's menu. Switching accounts in Dola's menu yourself is fine. If an account drops out of Dola's menu, the tool logs back in with its Google account (if set with **Google…**); otherwise log in to it with Dola's **Add Account**.
- Out accounts come back automatically when the free credits refresh (set the time under the accounts table; midnight by default).
- If you know how many free videos an account gets per day, enter it in **Free videos per account per day**. The tool then switches before the limit instead of waiting for Dola's message.
- **Credits per video** is only used for the counts when Dola's balance can't be read.
- Using several free accounts to get more free credits may go against Dola's terms. That's your call.

## If a step stops working

ChatGPT and Dola change their pages from time to time. The button and box locations are all in `selectors.js`. Update the one that broke, then reload the extension.
