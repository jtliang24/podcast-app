package io.github.jtliang24.podcastapp;

import android.media.AudioFormat;
import android.media.MediaCodec;
import android.media.MediaCodecList;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.os.SystemClock;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.ShortBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@CapacitorPlugin(name = "PodcastSpeech")
public class PodcastSpeechPlugin extends Plugin {
    private static final String MODEL_URL = "https://huggingface.co/ggerganov/whisper.cpp/resolve/"
        + "0b364b566045a405be7225ee1e415a073e04da77/ggml-tiny-q5_1.bin";
    private static final String CHECKSUM = "818710568da3ca15689e31a743197b520007872ff9576237bda97bd1b469c3d7";
    private static final int MODEL_SIZE = 32_152_673;
    private static final ExecutorService worker = Executors.newSingleThreadExecutor();

    private static native long loadModel(String path);
    private static native void stopModel(long context);
    private static native void freeModel(long context);
    private static native boolean feed(long context, float[] pcm, int channels, int rate, double time, Job target);

    private Job active;

    @PluginMethod
    public synchronized void recognize(PluginCall call) {
        if (active != null) {
            call.reject("Speech analysis is already running.");
            return;
        }
        active = new Job(call);
        worker.execute(active);
    }

    @PluginMethod
    public synchronized void sample(PluginCall call) {
        Job job = active;
        if (job == null || !job.sampling || !job.id.equals(call.getString("job"))) {
            call.reject("Speech session unavailable.");
            return;
        }
        worker.execute(() -> job.sample(call));
    }

    @PluginMethod
    public synchronized void cancel(PluginCall call) {
        if (active != null && active.id.equals(call.getString("job"))) {
            active.stop();
            active = null;
        }
        call.resolve();
    }

    @Override
    protected synchronized void handleOnDestroy() {
        if (active != null) active.stop();
    }

    private final class Job implements Runnable {
        final PluginCall call;
        final String id;
        private JSArray phrases = new JSArray();
        private final boolean sampling;
        private final int start;
        private long fromUs;
        private long untilUs;
        private long totalUs;
        private final int chunkSeconds;
        private final int windowSeconds;
        private int boundary;
        private volatile boolean cancelled;
        private volatile HttpURLConnection connection;
        private long context;
        private int progress;
        private double duration;

        Job(PluginCall call) {
            this.call = call;
            id = call.getString("job", "");
            sampling = !call.getData().has("start");
            start = call.getInt("start", 0);
            chunkSeconds = call.getInt("chunkSeconds", 300);
            windowSeconds = call.getInt("windowSeconds", 30);
            boundary = start + chunkSeconds;
        }

        synchronized void stop() {
            cancelled = true;
            if (context != 0) stopModel(context);
            if (connection != null) connection.disconnect();
            if (sampling) worker.execute(this::release);
        }

        void check() throws IOException {
            if (cancelled) throw new IOException("Speech analysis cancelled.");
        }

        void update(int percent) {
            if (!cancelled && percent > progress) {
                progress = percent;
                notifyListeners("progress", new JSObject().put("job", id).put("percent", percent));
            }
        }

        // Called on the worker thread by the native decoder.
        void addPhrase(double start, double end, byte[] text) {
            phrases.put(new JSObject().put("start", start).put("end", end)
                .put("text", new String(text, StandardCharsets.UTF_8)));
        }

        @Override
        public void run() {
            try {
                analyze();
                check();
                call.resolve(new JSObject().put("phrases", phrases).put("duration", sampling ? totalUs / 1e6 : duration));
            } catch (Exception | LinkageError ignored) {
                boolean stopped = cancelled;
                if (sampling) release();
                call.reject(stopped ? "Speech analysis cancelled." : "Could not analyze this audio.");
            } finally {
                if (!sampling) release();
            }
        }

        private void sample(PluginCall request) {
            try {
                check();
                double from = request.getDouble("start", -1d);
                double until = request.getDouble("end", -1d);
                if (!(from >= 0 && until > from && until <= totalUs / 1e6 && until - from <= 60)) {
                    throw new IOException("Invalid sample range.");
                }
                fromUs = Math.round(from * 1e6);
                untilUs = Math.round(until * 1e6);
                phrases = new JSArray();
                duration = 0;
                analyze();
                check();
                request.resolve(new JSObject().put("phrases", phrases).put("duration", until));
            } catch (Exception | LinkageError ignored) {
                release();
                request.reject(cancelled ? "Speech analysis cancelled." : "Could not analyze this audio.");
            }
        }

        private void release() {
            synchronized (this) {
                if (context != 0) freeModel(context);
                context = 0;
                cancelled = true;
            }
            synchronized (PodcastSpeechPlugin.this) {
                if (active == this) active = null;
            }
        }

        private void analyze() throws Exception {
            MediaExtractor extractor = new MediaExtractor();
            try {
                EpisodeDownloads downloads = new EpisodeDownloads(getContext());
                String episode = call.getString("episodeId");
                String revision = call.getString("revision", "");
                File audio = downloads.audio(episode);
                if (audio == null || !revision.equals(downloads.revision(episode))) {
                    throw new IOException("The download changed. Try again.");
                }
                try (FileInputStream input = new FileInputStream(audio)) {
                    extractor.setDataSource(input.getFD());
                }
                if (!revision.equals(downloads.revision(episode))) throw new IOException("The download changed. Try again.");
                analyzeTrack(extractor);
            } finally {
                extractor.release();
            }
        }

        private boolean verify(File file) throws Exception {
            if (file.length() != MODEL_SIZE) return false;
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            try (FileInputStream input = new FileInputStream(file)) {
                byte[] buffer = new byte[64 * 1024];
                for (int n; (n = input.read(buffer)) != -1;) {
                    check();
                    digest.update(buffer, 0, n);
                }
            }
            StringBuilder hash = new StringBuilder();
            for (byte value : digest.digest()) hash.append(Character.forDigit((value >>> 4) & 15, 16))
                .append(Character.forDigit(value & 15, 16));
            return CHECKSUM.contentEquals(hash);
        }

        private File model() throws Exception {
            File directory = getContext().getNoBackupFilesDir();
            File model = new File(directory, "ggml-tiny-q5_1.bin");
            if (verify(model)) return model;
            File partial = new File(directory, "ggml-tiny-q5_1.part");
            if (model.exists() && !model.delete()) throw new IOException("Unable to clear invalid model.");
            long deadline = SystemClock.elapsedRealtime() + 10 * 60_000;
            try {
                check();
                connection = NativeRequests.open(MODEL_URL, false, "application/octet-stream", deadline);
                check();
                if (connection.getResponseCode() != 200) throw new IOException("Model unavailable.");
                try (InputStream input = connection.getInputStream(); FileOutputStream output = new FileOutputStream(partial)) {
                    int size = 0;
                    byte[] buffer = new byte[64 * 1024];
                    for (int n; (n = input.read(buffer)) != -1;) {
                        check();
                        size += n;
                        if (size > MODEL_SIZE || SystemClock.elapsedRealtime() > deadline) throw new IOException("Invalid download.");
                        output.write(buffer, 0, n);
                        update(size * 20 / MODEL_SIZE);
                    }
                }
                if (!verify(partial) || !partial.renameTo(model)) throw new IOException("Model verification failed.");
                return model;
            } finally {
                if (connection != null) connection.disconnect();
                connection = null;
                partial.delete();
            }
        }

        private void analyzeTrack(MediaExtractor extractor) throws Exception {
            if (start < 0 || chunkSeconds <= 0 || windowSeconds <= 0) throw new IOException("Invalid chunk range.");
            for (int track = 0; track < extractor.getTrackCount(); track++) {
                MediaFormat format = extractor.getTrackFormat(track);
                String mime = format.getString(MediaFormat.KEY_MIME);
                if (mime == null || !mime.startsWith("audio/")) continue;
                extractor.selectTrack(track);
                long durationUs = format.getLong(MediaFormat.KEY_DURATION, 0);
                if (sampling) {
                    if (durationUs <= 0) throw new IOException("Unknown audio duration.");
                    totalUs = durationUs;
                    if (untilUs > 0) extractor.seekTo(fromUs, MediaExtractor.SEEK_TO_PREVIOUS_SYNC);
                } else if (start > 0) {
                    extractor.seekTo(Math.max(0, start - windowSeconds) * 1_000_000L, MediaExtractor.SEEK_TO_PREVIOUS_SYNC);
                }
                format.setInteger(MediaFormat.KEY_PCM_ENCODING, AudioFormat.ENCODING_PCM_16BIT);
                String decoder = new MediaCodecList(MediaCodecList.REGULAR_CODECS).findDecoderForFormat(format);
                if (decoder == null) break;
                MediaCodec codec = MediaCodec.createByCodecName(decoder);
                try {
                    if (context == 0) {
                        check();
                        System.loadLibrary("speech");
                        File weights = model();
                        check();
                        long loaded = loadModel(weights.getAbsolutePath());
                        synchronized (this) {
                            context = loaded;
                        }
                        if (context == 0) throw new IOException("Could not load speech model.");
                        update(20);
                    }
                    if (sampling && untilUs == 0) return;
                    codec.configure(format, null, null, 0);
                    codec.start();
                    decode(extractor, codec, durationUs);
                    return;
                } finally {
                    codec.release();
                }
            }
            throw new IOException("Unsupported audio format.");
        }

        private void decode(MediaExtractor extractor, MediaCodec codec, long durationUs) throws IOException {
            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            boolean done = false;
            boolean eos = false;
            while (!eos) {
                check();
                if (!done) {
                    int index = codec.dequeueInputBuffer(10_000);
                    if (index >= 0) {
                        int size = extractor.readSampleData(codec.getInputBuffer(index), 0);
                        done = size < 0 || (sampling && extractor.getSampleTime() >= untilUs);
                        if (done) size = 0;
                        codec.queueInputBuffer(index, 0, Math.max(0, size), done ? 0 : extractor.getSampleTime(),
                            done ? MediaCodec.BUFFER_FLAG_END_OF_STREAM : 0);
                        if (!done) extractor.advance();
                    }
                }
                int index = codec.dequeueOutputBuffer(info, 10_000);
                if (index < 0) continue;
                try {
                    if (info.size > 0 && (info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0) {
                        MediaFormat format = codec.getOutputFormat(index);
                        int channels = format.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
                        int rate = format.getInteger(MediaFormat.KEY_SAMPLE_RATE);
                        if (channels <= 0 || format.getInteger(MediaFormat.KEY_PCM_ENCODING, AudioFormat.ENCODING_PCM_16BIT)
                            != AudioFormat.ENCODING_PCM_16BIT) throw new IOException("Unsupported audio output.");
                        ByteBuffer buffer = codec.getOutputBuffer(index);
                        buffer.position(info.offset).limit(info.offset + info.size);
                        ShortBuffer data = buffer.order(ByteOrder.nativeOrder()).asShortBuffer();
                        int frames = data.remaining() / channels;
                        int first = sampling ? Math.max(0, (int) Math.ceil((fromUs - info.presentationTimeUs) * rate / 1e6)) : 0;
                        int last = sampling ? Math.min(frames, (int) Math.floor((untilUs - info.presentationTimeUs) * rate / 1e6)) : frames;
                        if (last <= first) continue;
                        data.position(first * channels);
                        float[] samples = new float[(last - first) * channels];
                        for (int i = 0; i < samples.length; ++i) samples[i] = data.get() / 32768f;
                        double timestamp = info.presentationTimeUs / 1e6 + (double) first / rate;
                        if (!feed(context, samples, channels, rate, timestamp, this)) {
                            throw new IOException("Speech analysis failed.");
                        }
                        if (sampling) continue;
                        duration = Math.max(duration, timestamp + (double) frames / rate);
                        // Give the last Whisper window time to return phrases that started before the boundary.
                        while (duration >= boundary + windowSeconds) {
                            JSObject chunk = new JSObject().put("phrases", phrases).put("duration", boundary);
                            notifyListeners("chunk", new JSObject().put("job", id).put("chunk", chunk));
                            phrases = new JSArray();
                            boundary += chunkSeconds;
                        }
                        if (durationUs > 0) update(Math.min(99, 20 + (int) (80 * info.presentationTimeUs / durationUs)));
                    }
                } finally {
                    eos = (info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0;
                    codec.releaseOutputBuffer(index, false);
                }
            }
            check();
            if (!sampling && duration <= 0) throw new IOException("No audio.");
            if (!feed(context, null, 0, 0, 0, this)) throw new IOException("Speech analysis failed.");
        }
    }
}
