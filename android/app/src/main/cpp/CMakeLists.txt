cmake_minimum_required(VERSION 3.22.1)
project(podcast_speech LANGUAGES C CXX)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)
set(BUILD_SHARED_LIBS OFF)
set(WHISPER_VERSION_BASE 1.9.6)
set(WHISPER_VERSION_MAJOR 1)
set(GGML_NATIVE OFF)
set(GGML_OPENMP OFF)
set(GGML_FMA OFF)
set(GGML_F16C OFF)
set(GGML_AVX OFF)
set(GGML_AVX2 OFF)
set(GGML_BMI2 OFF)
set(GGML_SSE42 OFF)
set(CMAKE_POLICY_DEFAULT_CMP0077 NEW)
include(FetchContent)
FetchContent_Declare(whisper
    URL https://codeload.github.com/ggml-org/whisper.cpp/tar.gz/refs/tags/v1.9.6
    SOURCE_SUBDIR ggml
    DOWNLOAD_EXTRACT_TIMESTAMP TRUE
    URL_HASH SHA256=7ab15dc88022d2425ad94dcffd8abbf1b6d7018089b4e48d6b40780738e0b445
)
# Skip the upstream example targets and their global -pthread flags.
FetchContent_MakeAvailable(whisper)
add_subdirectory("${whisper_SOURCE_DIR}/src" "${whisper_BINARY_DIR}/whisper-src")
target_compile_definitions(whisper PRIVATE WHISPER_VERSION="1.9.6")

if(EMSCRIPTEN)
    # Upstream's examples enable pthreads. We run one worker without SharedArrayBuffer.
    add_executable(speech speech.cpp)
    set_target_properties(speech PROPERTIES SUFFIX ".mjs")
    target_link_options(speech PRIVATE
        -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=worker
        -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=268435456 -sSTACK_SIZE=5242880
        -sEXPORTED_FUNCTIONS=_malloc,_free,_speech_load,_speech_feed,_speech_count,_speech_text,_speech_start,_speech_end
        -sEXPORTED_RUNTIME_METHODS=HEAPU8,HEAPF32,UTF8ToString
        -sFILESYSTEM=0 -sASSERTIONS=0 -msimd128
    )
else()
    add_library(speech SHARED speech.cpp)
endif()
target_link_libraries(speech PRIVATE whisper)
