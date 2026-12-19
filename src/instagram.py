import base64
import json
import os
import re
import sys
from instaloader import Instaloader, Post, Profile


def make_loader():
    loader = Instaloader(
        dirname_pattern='.',
        filename_pattern='{target}_{shortcode}',
        download_pictures=True,
        download_videos=True,
        download_video_thumbnails=False,
        download_geotags=False,
        download_comments=False,
        save_metadata=False,
        compress_json=False,
        post_metadata_txt_pattern='',
        storyitem_metadata_txt_pattern='',
        quiet=True,
    )
    session_b64 = os.environ.get('IG_SESSION_B64', '').strip()
    session_username = os.environ.get('IG_USERNAME', '').strip()
    if session_b64 or session_username:
        if not session_b64 or not session_username:
            raise RuntimeError('INSTAGRAM_SESSION_CONFIG_INCOMPLETE')
        try:
            session_data = json.loads(base64.b64decode(session_b64, validate=True))
            loader.load_session(session_username, session_data)
        except Exception as exc:
            raise RuntimeError('INSTAGRAM_SESSION_INVALID') from exc
        if not loader.test_login():
            raise RuntimeError('INSTAGRAM_SESSION_INVALID')
    return loader


def media_files(output_dir):
    return [
        name for name in os.listdir(output_dir)
        if os.path.isfile(os.path.join(output_dir, name))
        and name.lower().endswith(('.jpg', '.jpeg', '.png', '.webp', '.mp4', '.m4v', '.mov', '.webm'))
    ]


def download_story(loader, username, media_id, output_dir):
    if not loader.context.is_logged_in:
        raise RuntimeError('INSTAGRAM_SESSION_REQUIRED')
    profile = Profile.from_username(loader.context, username)
    found = False
    for story in loader.get_stories(userids=[profile.userid]):
        for item in story.get_items():
            if item.mediaid == int(media_id):
                loader.download_storyitem(item, 'story')
                found = True
                break
        if found:
            break
    if not found:
        raise RuntimeError('INSTAGRAM_STORY_NOT_FOUND_OR_EXPIRED')
    if not media_files(output_dir):
        raise RuntimeError('INSTAGRAM_STORY_MEDIA_EMPTY')
    print('Downloaded Instagram story media')


def download_all_highlights(loader, username, output_dir):
    if not loader.context.is_logged_in:
        raise RuntimeError('INSTAGRAM_SESSION_REQUIRED')
    profile = Profile.from_username(loader.context, username)
    count = 0
    for highlight in loader.get_highlights(profile):
        title = re.sub(r'[^A-Za-z0-9_-]+', '_', highlight.title).strip('_') or 'highlight'
        for item in highlight.get_items():
            loader.download_storyitem(item, title)
            count += 1
    if count == 0 or not media_files(output_dir):
        raise RuntimeError('INSTAGRAM_HIGHLIGHTS_EMPTY')
    print('Downloaded', count, 'Instagram highlight item(s)')


def main():
    if len(sys.argv) != 3:
        raise SystemExit('Usage: instagram.py INSTAGRAM_URL OUTPUT_DIR')
    url, output_dir = sys.argv[1], sys.argv[2]
    os.makedirs(output_dir, exist_ok=True)
    os.chdir(output_dir)

    story_match = re.match(r'^https?://(?:www\\.)?instagram\\.com/stories/([A-Za-z0-9_.]+)/([0-9]+)', url, re.IGNORECASE)
    if story_match:
        loader = make_loader()
        download_story(loader, story_match.group(1), story_match.group(2), output_dir)
        return

    post_match = re.match(r'^https?://(?:www\\.)?instagram\\.com/(?:p|reel|tv)/([A-Za-z0-9_-]+)', url, re.IGNORECASE)
    if post_match:
        loader = make_loader()
        post = Post.from_shortcode(loader.context, post_match.group(1))
        loader.download_post(post, target='instagram')
        media = media_files(output_dir)
        if not media:
            raise RuntimeError('No public media was returned for this Instagram post.')
        print('Downloaded', len(media), 'media file(s)')
        return

    profile_match = re.match(r'^https?://(?:www\\.)?instagram\\.com/([A-Za-z0-9_.]+)/?(?:\\?.*)?$', url, re.IGNORECASE)
    if profile_match and profile_match.group(1).lower() not in {'stories', 'explore', 'accounts', 'direct', 'reels', 'p', 'reel', 'tv'}:
        loader = make_loader()
        download_all_highlights(loader, profile_match.group(1), output_dir)
        return

    raise RuntimeError('UNSUPPORTED_INSTAGRAM_URL')


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        print('Instaloader: ' + type(exc).__name__ + ': ' + str(exc), file=sys.stderr)
        raise SystemExit(1)
