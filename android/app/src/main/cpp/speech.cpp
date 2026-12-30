#include "whisper.h"

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdint>
#include <string>
#include <vector>

namespace {
constexpr int rate = WHISPER_SAMPLE_RATE;
constexpr int window = 30 * rate;
constexpr int overlap = 4 * rate;
constexpr int languageRefreshWindows = 10;

struct Segment {
    double start;
    double end;
    std::string text;
};

struct Speech {
    whisper_context *context;
    std::atomic<bool> cancelled{false};
    std::vector<float> pcm;
    std::vector<Segment> results;
    int64_t origin = 0;
    bool first = true;
    const char *language = "auto";
    int windowsSinceDetection = 0;

    explicit Speech(whisper_context *context) : context(context) {
        pcm.reserve(window);
    }

    ~Speech() { whisper_free(context); }

    bool recognize(bool last) {
        if (cancelled || pcm.empty()) return !cancelled;
        auto params = whisper_full_default_params(WHISPER_SAMPLING_GREEDY);
#ifdef __EMSCRIPTEN__
        params.n_threads = 1;
#endif
        // Auto detection runs an additional full encoder pass. Reuse the language for
        // consecutive confident windows, with periodic checks for language changes.
        const bool detect = windowsSinceDetection == 0;
        params.language = detect ? "auto" : language;
        params.print_progress = false;
        params.print_realtime = false;
        params.print_timestamps = false;
        params.no_context = true;
        params.token_timestamps = true;
        params.split_on_word = true;
        params.max_len = 64;
        params.abort_callback_user_data = this;
        params.abort_callback = [](void *data) { return static_cast<Speech *>(data)->cancelled.load(); };
        if (whisper_full(context, params, pcm.data(), static_cast<int>(pcm.size())) != 0 || cancelled) return false;
        // Each window owns half of its overlap with the adjacent window.
        double start = static_cast<double>(origin) / rate;
        double duration = static_cast<double>(pcm.size()) / rate;
        double confidence = 0;
        int tokens = 0;
        for (int i = 0; i < whisper_full_n_segments(context); ++i) {
            double from = whisper_full_get_segment_t0(context, i) / 100.;
            double to = std::min(duration, whisper_full_get_segment_t1(context, i) / 100.);
            double midpoint = (from + to) / 2;
            if ((!first && midpoint < 2) || (!last && midpoint >= duration - 2) || from >= to) continue;
            results.push_back({start + from, start + to, whisper_full_get_segment_text(context, i)});
            if (whisper_full_get_segment_no_speech_prob(context, i) >= params.no_speech_thold) continue;
            for (int j = 0; j < whisper_full_n_tokens(context, i); ++j) {
                if (whisper_full_get_token_id(context, i, j) >= whisper_token_eot(context)) continue;
                confidence += whisper_full_get_token_p(context, i, j);
                ++tokens;
            }
        }
        if (tokens > 0 && confidence / tokens >= 0.5) {
            if (detect) language = whisper_lang_str(whisper_full_lang_id(context));
            windowsSinceDetection = (windowsSinceDetection + 1) % languageRefreshWindows;
        } else {
            windowsSinceDetection = 0;
        }
        if (!last) {
            pcm.erase(pcm.begin(), pcm.end() - overlap);
            origin += window - overlap;
            first = false;
        }
        return true;
    }

    // A probe can seek backwards or overlap an earlier one. Keep the weights and
    // language detection, but never carry PCM or window ownership across a seek.
    bool finish() {
        if (!recognize(true)) return false;
        pcm.clear();
        first = true;
        return true;
    }

    bool feed(const float *samples, int frames, int channels, int inputRate, double timestamp) {
        if (cancelled || inputRate <= 0 || channels <= 0 || frames < 0 || !std::isfinite(timestamp)) return false;
        int64_t start = std::llround(timestamp * rate);
        if (pcm.empty()) origin = std::max<int64_t>(0, start);
        int64_t next = origin + pcm.size();
        // Honor decoder timestamps, including gaps and negative codec priming timestamps.
        if (start > next + rate) {
            if (!recognize(true)) return false;
            pcm.clear();
            first = true;
            windowsSinceDetection = 0;
            origin = next = start;
        }
        while (next < start) {
            pcm.push_back(0);
            ++next;
            if (pcm.size() == window && !recognize(false)) return false;
        }
        int64_t end = start + std::llround(static_cast<double>(frames) * rate / inputRate);
        for (; next < end; ++next) {
            double index = static_cast<double>(next - start) * inputRate / rate;
            int frame = std::min(frames - 1, static_cast<int>(index));
            float sum = 0;
            for (int c = 0; c < channels; ++c) sum += samples[frame * channels + c];
            pcm.push_back(sum / channels);
            if (pcm.size() == window && !recognize(false)) return false;
        }
        return true;
    }
};

whisper_context_params options() {
    whisper_log_set([](ggml_log_level, const char *, void *) {}, nullptr);
    auto params = whisper_context_default_params();
    params.use_gpu = false;
    return params;
}
}

#ifdef __EMSCRIPTEN__
extern "C" {
Speech *speech_load(void *bytes, int size) {
    auto *context = whisper_init_from_buffer_with_params(bytes, size, options());
    return context ? new Speech(context) : nullptr;
}

bool speech_feed(Speech *speech, float *samples, int frames, int channels, int inputRate, double timestamp) {
    speech->results.clear();
    return samples ? speech->feed(samples, frames, channels, inputRate, timestamp) : speech->finish();
}

int speech_count(Speech *speech) { return speech->results.size(); }
const char *speech_text(Speech *speech, int i) { return speech->results[i].text.c_str(); }
double speech_start(Speech *speech, int i) { return speech->results[i].start; }
double speech_end(Speech *speech, int i) { return speech->results[i].end; }
}
#endif

#ifdef __ANDROID__
#include <jni.h>

extern "C" JNIEXPORT jlong JNICALL
Java_io_github_jtliang24_podcastapp_PodcastSpeechPlugin_loadModel(JNIEnv *env, jclass, jstring path) {
    const char *filename = env->GetStringUTFChars(path, nullptr);
    if (!filename) return 0;
    auto *context = whisper_init_from_file_with_params(filename, options());
    env->ReleaseStringUTFChars(path, filename);
    return context ? reinterpret_cast<jlong>(new Speech(context)) : 0;
}

extern "C" JNIEXPORT void JNICALL
Java_io_github_jtliang24_podcastapp_PodcastSpeechPlugin_stopModel(JNIEnv *, jclass, jlong pointer) {
    reinterpret_cast<Speech *>(pointer)->cancelled = true;
}

extern "C" JNIEXPORT void JNICALL
Java_io_github_jtliang24_podcastapp_PodcastSpeechPlugin_freeModel(JNIEnv *, jclass, jlong pointer) {
    delete reinterpret_cast<Speech *>(pointer);
}

extern "C" JNIEXPORT jboolean JNICALL
Java_io_github_jtliang24_podcastapp_PodcastSpeechPlugin_feed(
    JNIEnv *env, jclass, jlong pointer, jfloatArray samples, jint channels, jint inputRate,
    jdouble timestamp, jobject target) {
    auto *speech = reinterpret_cast<Speech *>(pointer);
    speech->results.clear();
    if (samples) {
        jfloat *data = env->GetFloatArrayElements(samples, nullptr);
        if (!data) return false;
        int frames = env->GetArrayLength(samples) / channels;
        bool ok = speech->feed(data, frames, channels, inputRate, timestamp);
        env->ReleaseFloatArrayElements(samples, data, JNI_ABORT);
        if (!ok) return false;
    } else if (!speech->finish()) {
        return false;
    }
    if (speech->results.empty()) return true;
    jclass type = env->GetObjectClass(target);
    jmethodID append = env->GetMethodID(type, "addPhrase", "(DD[B)V");
    if (!append) return false;
    for (const auto &phrase : speech->results) {
        // Java strings use modified UTF-8 in JNI. Pass UTF-8 bytes to preserve supplementary characters.
        auto size = static_cast<jsize>(phrase.text.size());
        jbyteArray text = env->NewByteArray(size);
        if (!text) return false;
        env->SetByteArrayRegion(text, 0, size, reinterpret_cast<const jbyte *>(phrase.text.data()));
        env->CallVoidMethod(target, append, phrase.start, phrase.end, text);
        env->DeleteLocalRef(text);
        if (env->ExceptionCheck()) return false;
    }
    return true;
}
#endif
