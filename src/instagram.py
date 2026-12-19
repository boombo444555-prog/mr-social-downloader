import os, sys
from instaloader import Instaloader, Post

def main():
    if len(sys.argv) != 3:
        raise SystemExit('Usage: instagram.py SHORTCODE OUTPUT_DIR')
    shortcode, output_dir = sys.argv[1], sys.argv[2]
    os.makedirs(output_dir, exist_ok=True)
    os.chdir(output_dir)
    loader = Instaloader(dirname_pattern='.', filename_pattern='{shortcode}',
        download_pictures=True, download_videos=True, download_video_thumbnails=False,
        download_geotags=False, download_comments=False, save_metadata=False,
        compress_json=False, post_metadata_txt_pattern='',
        storyitem_metadata_txt_pattern='', quiet=True)
    post = Post.from_shortcode(loader.context, shortcode)
    loader.download_post(post, target='instagram')
    media = [n for n in os.listdir(output_dir) if os.path.isfile(os.path.join(output_dir, n))
        and n.lower().endswith(('.jpg','.jpeg','.png','.webp','.mp4','.m4v','.mov','.webm'))]
    if not media:
        raise RuntimeError('No public media was returned for this Instagram post.')
    print('Downloaded', len(media), 'media file(s)')

if __name__ == '__main__':
    try: main()
    except Exception as exc:
        print('Instaloader: ' + type(exc).__name__ + ': ' + str(exc), file=sys.stderr)
        raise SystemExit(1)
