---
title: "Share your app setup as one file (yes, even MSI Afterburner)"
slug: share-your-app-setup
description: "Your Endstate setup is a portable file, so you can hand someone your app config: VS Code keybindings, MSI Afterburner settings, Neovim config. Here's how, and what to check before you send it."
published: 2026-07-04
updated: 2026-12-29
tags:
  - windows
  - config-sharing
  - settings
  - endstate
author: Hugo Ander Kivi
status: published
---

I built Endstate to move my own setup to a new machine. Somewhere along the way I realized it does something I hadn't set out to build: because a setup is just a file, you can make one for someone *else*.

If you are setting up your own fresh PC rather than sharing with someone else, [the complete Windows setup guide](/blog/new-windows-pc-setup-guide) covers the apps, settings, data, and offline-copy workflow.

That sounds small. It isn't. There's no clean way today to give a friend your MSI Afterburner settings, or the VS Code and terminal config you spent months tuning. You screenshot your settings, or you write a doc, or you tell them "just copy mine" and then walk them through it click by click. Endstate turns that into: send a file.

## How it works

A setup is a portable file, and it's yours the moment it's saved. That one is for you. For someone else, you make a separate file:

1. Pick the apps and run the command below. Those apps and their settings go into one file, made for giving away.
2. Look through it (more on that below), then send it however you send files. A message, a shared drive, a private repo.
3. The other person opens it in Endstate. Restoring settings is opt-in, and they can untick any app, so they choose exactly what to pull in.

That last point is what makes it useful rather than invasive. They don't have to take your whole machine. They can restore only your MSI Afterburner settings, or only your Neovim config, and ignore the rest.

Here's the command, with VS Code and Neovim as the example:

```
endstate capture --share --only microsoft-visualstudiocode,neovim-neovim --out my-setup.endstate
```

It's a terminal command, and the desktop app doesn't install it. On Windows, download `endstate-windows-amd64.zip` from the [latest release](https://github.com/substrate-systems/endstate/releases/latest), unzip it, run `.\endstate bootstrap` in that folder once, and open a new terminal. A plain `endstate capture` saves your own setup and lists your apps. The first name in the brackets is the one to use after `--only`.

## What you can actually share

Almost anything Endstate saves settings for, which is 200+ of the apps on [this list](/endstate/apps). A few that people spend real time tuning and would happily take from someone who's already done the work:

- **MSI Afterburner** — the settings you don't want to rebuild by hand. The profiles for your graphics card stay with you, because they're made for that one card.
- **VS Code, Neovim, Windows Terminal** — a teammate's editor and terminal settings, keybindings, and snippets, so a new hire starts from your standard instead of default.
- **Blender, Ableton** — Blender 4.0's presets and saved keymaps, and Ableton's user presets, the stuff that takes ages to get right. Endstate doesn't find Ableton through winget, so add it to `--only` as `apps.ableton-live`. The other person installs Ableton themselves; only its presets travel.

OBS Studio isn't one of them. Its scenes and profiles can hold a stream key, so Endstate leaves them out.

This is dotfiles, but for normal apps and normal people. Dotfiles have always been a developer thing, kept in a repo and stitched together by hand. Endstate does the same job for 200+ apps, GUI ones included, without asking anyone to learn git.

## What it leaves out, and what to check

Most of your credentials. The settings modules deliberately leave out the tokens, API keys, and account state that Endstate knows about, so your VS Code setup doesn't carry your sync token. A file made with `--share` also skips a few more things, like your SSH config.

It can't know every place, though. A login can sit in an ordinary settings file, like a key that you pasted into an extension's settings. `--share` replaces your Windows account name in folder paths, email addresses, and your computer's name. It doesn't look for passwords or keys, so you have to.

So before you give a setup to someone:

1. Only send a file that you made with `--share`. Keep your own save private.
2. Look through it yourself. Rename a copy to `.zip`, open it, and read what's in the `configs` folder.
3. If you find a login, take that app out of `--only`, make the file again, and delete the old one.

An earlier version of this post said that sharing your setup doesn't leak your logins. That was wrong. If you've already sent one to someone, look through it, and change any login you find.

## Where this is going

Right now this works because the setup is a plain, portable file and restore is per-app. There's no big "Share" button in the UI yet; you make the file with one command and share it the way you'd share any file. I think that's the honest version worth shipping first: the capability is real today, and it's real *because* your setup isn't locked inside an account or a cloud you don't control.

If you want to try it, make a file with `--share`, look through it, and send it to someone whose machine could use your good taste. They open it with the [Endstate app](/download). The [product page](/endstate) has the full picture.
