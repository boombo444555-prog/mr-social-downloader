#!/usr/bin/env python3
"""Create a base64 Instaloader session value for the MR Downloader Render env."""
import base64
import json
import sys

from instaloader import Instaloader

username = input("Instagram username: ").strip()
if not username:
    raise SystemExit("A username is required.")

loader = Instaloader()
try:
    loader.load_session_from_file(username)
    print("Loaded the existing local Instaloader session.")
except FileNotFoundError:
    print("No local session found. Instagram will ask you to sign in now.")
    loader.interactive_login(username)
    loader.save_session_to_file()

if not loader.test_login():
    raise SystemExit("Instagram session validation failed. Try logging in again.")

session_json = json.dumps(loader.save_session(), separators=(",", ":")).encode("utf-8")
print("\nCopy the following value into Render as IG_SESSION_B64 (keep it secret):\n")
print(base64.b64encode(session_json).decode("ascii"))
print("\nAlso set IG_USERNAME to:", username)
