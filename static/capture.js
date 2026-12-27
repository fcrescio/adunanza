(() => {
  const upload = document.querySelector('#upload');
  if (!upload) return;
  const composer = document.querySelector('#post-composer');
  const artifactField = composer.querySelector('input[name=artifacts]');
  const bodyField = composer.querySelector('textarea[name=body]');
  const submit = document.querySelector('#publish-post');
  const attachmentList = document.querySelector('#attached-artifacts');
  const attachments = new Map();
  const uploadButton = upload.querySelector('button');
  const uploadInput = upload.querySelector('input[type=file]');
  const uploadOutput = upload.querySelector('output');
  const controls = document.querySelector('#device-capture');
  const recordButton = document.querySelector('#record-audio');
  const photoButton = document.querySelector('#take-photo');
  const nativePhoto = document.querySelector('#native-photo');
  const nativeAudio = document.querySelector('#native-audio');
  const fallbackCamera = document.querySelector('#native-camera-fallback');
  const photoRetry = document.querySelector('#photo-retry');
  const retryPhoto = document.querySelector('#retry-photo');
  const discardPhoto = document.querySelector('#discard-photo');
  const status = document.querySelector('#capture-status');
  const audioPanel = document.querySelector('#audio-preview');
  const audio = document.querySelector('#recorded-audio');
  const attachAudio = document.querySelector('#attach-audio');
  const discardAudio = document.querySelector('#discard-audio');
  const cameraPanel = document.querySelector('#camera-preview');
  const video = document.querySelector('#camera-video');
  const capturePhoto = document.querySelector('#capture-photo');
  const cancelCamera = document.querySelector('#cancel-camera');
  const limit = Number(upload.closest('.artifact-tools').dataset.uploadLimit);
  const mobile = navigator.userAgentData?.mobile || /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
  let mode = 'idle';
  let stream = null;
  let recorder = null;
  let audioFile = null;
  let photoFile = null;
  let previewURL = '';
  let timer = null;
  let leaving = false;

  controls.hidden = false;
  upload.closest('.artifact-tools').classList.add('enhanced');
  uploadButton.hidden = true;
  function selectedIDs() {
    return artifactField.value.split(',').map(id => id.trim()).filter(Boolean);
  }
  function updateAttachments() {
    const ids = [...new Set(selectedIDs())];
    bodyField.required = ids.length === 0;
    attachmentList.replaceChildren();
    for (const id of ids) {
      const file = attachments.get(id);
      const name = file?.filename || 'Artifact #' + id;
      const item = document.createElement('li');
      const label = document.createElement('span');
      label.className = 'attachment-name';
      label.textContent = name;
      label.title = name;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'attachment-remove';
      remove.dataset.remove = id;
      remove.setAttribute('aria-label', 'Remove ' + name);
      remove.textContent = '×';
      item.append(label, remove);
      attachmentList.append(item);
    }
    attachmentList.hidden = ids.length === 0;
  }
  artifactField.addEventListener('input', updateAttachments);
  attachmentList.addEventListener('click', event => {
    const remove = event.target.closest('[data-remove]');
    if (!remove) return;
    artifactField.value = selectedIDs().filter(id => id !== remove.dataset.remove).join(',');
    updateAttachments();
    uploadOutput.textContent = '';
    status.textContent = 'Attachment removed from draft.';
  });
  updateAttachments();

  function setMode(next) {
    mode = next;
    if (mode === 'stopping') { clearInterval(timer); timer = null; }
    const idle = mode === 'idle';
    recordButton.disabled = !idle && mode !== 'recording';
    recordButton.querySelector('.tool-label').textContent = mode === 'recording' ? 'Stop recording' : 'Record audio';
    recordButton.dataset.recording = String(mode === 'recording');
    photoButton.disabled = !idle;
    uploadButton.disabled = !idle;
    uploadInput.disabled = !idle;
    submit.disabled = !idle;
    audioPanel.hidden = mode !== 'audio-ready' && mode !== 'uploading-audio';
    attachAudio.disabled = mode !== 'audio-ready';
    discardAudio.disabled = mode !== 'audio-ready';
    cameraPanel.hidden = mode !== 'camera' && mode !== 'capturing';
    capturePhoto.disabled = mode !== 'camera' || video.readyState < 2;
    cancelCamera.disabled = mode !== 'camera';
    fallbackCamera.disabled = !idle;
    photoRetry.hidden = mode !== 'photo-retry';
  }

  function stopStream() {
    if (stream) stream.getTracks().forEach(track => track.stop());
    stream = null;
    video.srcObject = null;
  }

  function clearAudio() {
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    if (previewURL) URL.revokeObjectURL(previewURL);
    previewURL = '';
    audioFile = null;
  }

  function finishCapture() {
    clearInterval(timer);
    timer = null;
    stopStream();
    recorder = null;
  }

  function timestamp() {
    return new Date().toISOString().replace(/[:.]/g, '-');
  }

  function uploadError(error) {
    return error instanceof Error ? error.message : 'Upload failed. Please try again.';
  }

  async function uploadArtifact(file) {
    if (!file || file.size === 0) throw new Error('The capture is empty. Please try again.');
    if (file.size > limit) throw new Error('Artifact exceeds the upload limit. Try a shorter recording or smaller photo.');
    const form = new FormData();
    form.append('file', file, file.name);
    const response = await fetch(upload.action, {method: 'POST', body: form});
    let result;
    try { result = await response.json(); } catch { throw new Error('Upload failed (HTTP ' + response.status + ').'); }
    if (!response.ok || !result.id) throw new Error(result.error || 'Upload failed.');
    attachments.set(String(result.id), result);
    artifactField.value = [...new Set([...selectedIDs(), String(result.id)])].join(',');
    updateAttachments();
    return result;
  }

  async function uploadSelectedFile() {
    if (mode !== 'idle') return;
    const file = uploadInput.files[0];
    if (!file) return;
    uploadButton.hidden = true;
    setMode('uploading');
    status.textContent = '';
    uploadOutput.textContent = 'Uploading…';
    try {
      const result = await uploadArtifact(file);
      uploadOutput.textContent = 'Artifact #' + result.id + ' attached';
      uploadInput.value = '';
    } catch (error) {
      uploadOutput.textContent = uploadError(error);
      uploadButton.textContent = 'Retry file upload';
      uploadButton.hidden = false;
    } finally {
      setMode('idle');
    }
  }
  upload.addEventListener('submit', event => {
    event.preventDefault();
    uploadSelectedFile();
  });
  uploadInput.addEventListener('change', uploadSelectedFile);

  composer.addEventListener('submit', event => {
    if (mode !== 'idle') event.preventDefault();
  });

  async function uploadPhoto(file) {
    if (!file) return;
    photoFile = file;
    setMode('uploading');
    uploadOutput.textContent = '';
    status.textContent = 'Uploading photo…';
    try {
      const result = await uploadArtifact(file);
      status.textContent = 'Photo attached as artifact #' + result.id;
      photoFile = null;
      setMode('idle');
    } catch (error) {
      status.textContent = uploadError(error);
      setMode('photo-retry');
    }
  }

  retryPhoto.addEventListener('click', () => uploadPhoto(photoFile));
  discardPhoto.addEventListener('click', () => {
    photoFile = null;
    setMode('idle');
    status.textContent = 'Photo discarded.';
  });

  nativePhoto.addEventListener('change', () => {
    const file = nativePhoto.files[0];
    nativePhoto.value = '';
    if (file && mode === 'idle') uploadPhoto(file);
  });

  function previewRecording(file) {
    clearAudio();
    audioFile = file;
    previewURL = URL.createObjectURL(file);
    audio.src = previewURL;
    setMode('audio-ready');
    status.textContent = 'Recording ready to attach.';
  }

  nativeAudio.addEventListener('change', () => {
    const file = nativeAudio.files[0];
    nativeAudio.value = '';
    if (file && mode === 'idle') previewRecording(file);
  });

  recordButton.addEventListener('click', async () => {
    if (mode === 'recording') {
      setMode('stopping');
      status.textContent = 'Finishing recording…';
      recorder.stop();
      return;
    }
    if (mode !== 'idle') return;
    fallbackCamera.hidden = true;
    uploadOutput.textContent = '';
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      status.textContent = 'Browser recording needs HTTPS or localhost. You can choose an audio file from your device.';
      nativeAudio.click();
      return;
    }
    setMode('requesting');
    status.textContent = 'Waiting for microphone permission…';
    try {
      stream = await navigator.mediaDevices.getUserMedia({audio: true, video: false});
      if (leaving) { stopStream(); return; }
      const supported = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4']
        .find(type => MediaRecorder.isTypeSupported(type));
      const activeRecorder = new MediaRecorder(stream, {
        ...(supported ? {mimeType: supported} : {}),
        audioBitsPerSecond: 64000
      });
      recorder = activeRecorder;
      const chunks = [];
      let size = 0;
      let failed = false;
      activeRecorder.addEventListener('dataavailable', event => {
        if (failed || leaving || recorder !== activeRecorder || !event.data.size) return;
        size += event.data.size;
        if (size > limit) {
          failed = true;
          status.textContent = 'Recording exceeded the upload limit. Try a shorter recording.';
          if (activeRecorder.state !== 'inactive') activeRecorder.stop();
          setMode('stopping');
          return;
        }
        chunks.push(event.data);
        if (size >= limit * 0.9 && activeRecorder.state === 'recording') {
          setMode('stopping');
          activeRecorder.stop();
        }
      });
      activeRecorder.addEventListener('error', () => {
        if (leaving || recorder !== activeRecorder) return;
        failed = true;
        status.textContent = 'Recording failed. Please try again.';
        if (activeRecorder.state !== 'inactive') activeRecorder.stop();
        setMode('stopping');
      });
      activeRecorder.addEventListener('stop', () => {
        if (leaving || recorder !== activeRecorder) return;
        const recordingType = activeRecorder.mimeType || chunks[0]?.type || 'audio/webm';
        finishCapture();
        if (failed || !size) {
          if (!failed) status.textContent = 'No audio was recorded. Please try again.';
          setMode('idle');
          return;
        }
        const mediaType = recordingType.split(';')[0];
        const extension = ({'audio/mp4':'m4a','audio/ogg':'ogg','audio/mpeg':'mp3','audio/wav':'wav'})[mediaType] || 'webm';
        previewRecording(new File(chunks, 'recording-' + timestamp() + '.' + extension, {type: recordingType}));
      });
      activeRecorder.start(1000);
      setMode('recording');
      const started = Date.now();
      function tick() {
        const elapsed = Math.floor((Date.now() - started) / 1000);
        status.textContent = 'Recording ' + Math.floor(elapsed / 60) + ':' + String(elapsed % 60).padStart(2, '0');
      }
      tick();
      timer = setInterval(tick, 1000);
    } catch (error) {
      finishCapture();
      setMode('idle');
      status.textContent = 'Could not access the microphone. Check browser permissions or upload an audio file.';
    }
  });

  attachAudio.addEventListener('click', async () => {
    if (!audioFile || mode !== 'audio-ready') return;
    setMode('uploading-audio');
    status.textContent = 'Uploading recording…';
    try {
      const result = await uploadArtifact(audioFile);
      clearAudio();
      setMode('idle');
      status.textContent = 'Recording attached as artifact #' + result.id;
    } catch (error) {
      setMode('audio-ready');
      status.textContent = uploadError(error);
    }
  });

  discardAudio.addEventListener('click', () => {
    clearAudio();
    setMode('idle');
    status.textContent = 'Recording discarded.';
  });

  fallbackCamera.addEventListener('click', () => nativePhoto.click());
  photoButton.addEventListener('click', async () => {
    if (mode !== 'idle') return;
    fallbackCamera.hidden = true;
    uploadOutput.textContent = '';
    if (mobile || !navigator.mediaDevices?.getUserMedia) {
      status.textContent = 'Choose or take a photo on your device.';
      nativePhoto.click();
      return;
    }
    setMode('requesting');
    status.textContent = 'Waiting for camera permission…';
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: {facingMode: {ideal: 'environment'}}, audio: false
      });
      if (leaving) { stopStream(); return; }
      video.srcObject = stream;
      setMode('camera');
      status.textContent = 'Frame the photo and capture it.';
      await video.play();
      if (mode === 'camera') capturePhoto.disabled = video.readyState < 2;
    } catch (error) {
      stopStream();
      setMode('idle');
      fallbackCamera.hidden = false;
      status.textContent = 'Could not access the camera. Check permissions or use the device camera.';
    }
  });

  video.addEventListener('loadeddata', () => {
    if (mode === 'camera') capturePhoto.disabled = false;
  });
  cancelCamera.addEventListener('click', () => {
    stopStream();
    setMode('idle');
    status.textContent = 'Camera closed.';
  });
  capturePhoto.addEventListener('click', () => {
    if (mode !== 'camera' || !video.videoWidth || !video.videoHeight) return;
    setMode('capturing');
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 2048 / Math.max(video.videoWidth, video.videoHeight));
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
    stopStream();
    canvas.toBlob(blob => {
      if (leaving) return;
      if (!blob) {
        setMode('idle');
        status.textContent = 'Could not capture photo. Please try again.';
        return;
      }
      uploadPhoto(new File([blob], 'photo-' + timestamp() + '.jpg', {type: 'image/jpeg'}));
    }, 'image/jpeg', 0.9);
  });

  window.addEventListener('beforeunload', event => {
    if (mode !== 'idle') {
      event.preventDefault();
      event.returnValue = '';
    }
  });
  window.addEventListener('pagehide', () => {
    leaving = true;
    if (recorder && recorder.state !== 'inactive') recorder.stop();
    finishCapture();
    clearAudio();
    photoFile = null;
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted) {
      leaving = false;
      setMode('idle');
      status.textContent = '';
    }
  });
})();
