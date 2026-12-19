const form = document.querySelector('#form');
const input = document.querySelector('#url');
const button = document.querySelector('#submit');
const status = document.querySelector('#status');

document.querySelector('#year').textContent = new Date().getFullYear();

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const url = input.value.trim();
  if (!url) return;

  const requestId = crypto.randomUUID();
  let progressTimer;
  button.disabled = true;
  button.textContent = 'Preparing…';
  status.className = 'status';
  status.textContent = 'Connecting to the source…';

  try {
    const updateProgress = async () => {
      try {
        const progressResponse = await fetch(`/api/progress/${encodeURIComponent(requestId)}`, { cache: 'no-store' });
        if (!progressResponse.ok) return;
        const progress = await progressResponse.json();
        if (progress.message) status.textContent = progress.message;
        if (progress.stage === 'downloading') button.textContent = 'Downloading…';
        if (progress.stage === 'packaging') button.textContent = 'Preparing album…';
        if (progress.stage === 'ready') button.textContent = 'Sending video…';
        if (progress.stage === 'failed' && progress.message) status.textContent = progress.message;
      } catch {}
    };
    progressTimer = setInterval(updateProgress, 1000);
    updateProgress();
    const response = await fetch('/api/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, requestId })
    });

    if (!response.ok) {
      let message = 'Download failed. Please try another link.';
      try {
        const data = await response.json();
        if (data.error) message = data.error;
      } catch {}
      throw new Error(message);
    }

    status.textContent = 'Preparing your download…';
    const blob = await response.blob();
    if (!blob.size) throw new Error('The server returned an empty file. Please try again.');

    const objectUrl = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    const filenamePart = (response.headers.get('Content-Disposition') || '').split('filename=')[1];
    anchor.download = filenamePart ? filenamePart.replaceAll('\"', '') : 'mr-downloader-download';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);

    status.className = 'status success';
    status.textContent = 'Your download is ready.';
  } catch (error) {
    status.className = 'status error';
    status.textContent = error.message || 'Something went wrong. Please try again.';
  } finally {
    if (progressTimer) clearInterval(progressTimer);
    button.disabled = false;
    button.textContent = 'Download video ↗';
  }
});
