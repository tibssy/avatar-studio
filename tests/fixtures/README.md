# Test fixtures

`source-portrait.jpg` is a downscaled copy of the NASA portrait **"Neil Armstrong pose"** by NASA, which is in the public domain. Source: [Wikimedia Commons](https://commons.wikimedia.org/wiki/File:Neil_Armstrong_pose.jpg).

`face-clip-smile.mp4` is a 3.6-second clip that starts neutral, blends into a locally image-warped smile, holds it, then returns to neutral. The lab smoke tests convert it to a raw camera feed to exercise MediaPipe tracking on a fake webcam; the background test also uses `source-portrait.jpg` as a local uploaded background image. The smile is a synthetic image warp of the portrait, not a recording of the person.

`stt-speech.wav` is a 6.15-second 16 kHz mono clip of locally synthesized neural TTS speech ("By the starlight of the ancient forest, I summon a little magic just for you. Behold.") used as a fake microphone feed for the live TinyASR + Silero VAD smoke test. It is synthetic speech, not a recording of a person.

All fixtures exist only for tests. The person depicted is not associated with this project in any way. The fixtures are not loaded by the deployed application.
