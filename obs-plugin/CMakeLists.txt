cmake_minimum_required(VERSION 3.28)
project(ojowaPTM-obs VERSION 1.0.1 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# CPack configuration for MSI installer
set(CPACK_GENERATOR "WIX")
set(CPACK_PACKAGE_NAME "ojowaPTM OBS Microphone Plugin")
set(CPACK_PACKAGE_VENDOR "ojowa")
set(CPACK_PACKAGE_DESCRIPTION_SUMMARY "ojowaPTM OBS Microphone Plugin")
set(CPACK_PACKAGE_VERSION "${PROJECT_VERSION}")
set(CPACK_PACKAGE_INSTALL_DIRECTORY "obs-studio/plugins/ojowaptm-obs")
set(CPACK_WIX_UPGRADE_GUID "a1b2c3d4-e5f6-7890-abcd-ef1234567890")
set(CPACK_WIX_CULTURES "en-US")
set(CPACK_WIX_PRODUCT_NAME "ojowaPTM OBS Microphone Plugin ${PROJECT_VERSION}")

set(OBS_SOURCE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../obs-studio" CACHE PATH
    "Optional OBS source tree used for development builds")
set(OBS_INSTALL_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../obs-install" CACHE PATH
    "Optional OBS install prefix")
set(OBS_INCLUDE_DIR "" CACHE PATH "Directory containing obs.h")
set(OBS_CONFIG_INCLUDE_DIR "" CACHE PATH "Directory containing generated obsconfig.h")
set(OBS_W32_PTHREADS_INCLUDE_DIR "" CACHE PATH "Directory containing w32-pthreads headers")
set(OBS_DEPS_DIR "" CACHE PATH "OBS dependency prefix containing WebSocket++ and Asio")

if(NOT OBS_INCLUDE_DIR)
    set(OBS_INCLUDE_DIR "${OBS_SOURCE_DIR}/libobs")
endif()
if(NOT OBS_CONFIG_INCLUDE_DIR)
    set(OBS_CONFIG_INCLUDE_DIR "${OBS_SOURCE_DIR}/build/config")
endif()
if(NOT OBS_W32_PTHREADS_INCLUDE_DIR)
    set(OBS_W32_PTHREADS_INCLUDE_DIR "${OBS_SOURCE_DIR}/deps/w32-pthreads")
endif()

file(GLOB OBS_DEPS_INCLUDE_HINTS "${OBS_SOURCE_DIR}/.deps/obs-deps-*/include")
if(OBS_DEPS_DIR)
    list(PREPEND OBS_DEPS_INCLUDE_HINTS "${OBS_DEPS_DIR}/include")
endif()
find_path(WEBSOCKETPP_INCLUDE_DIR websocketpp/server.hpp
    HINTS ${OBS_DEPS_INCLUDE_HINTS})
find_path(ASIO_INCLUDE_DIR asio.hpp
    HINTS ${OBS_DEPS_INCLUDE_HINTS})

find_library(OBS_LIBRARY NAMES obs obs.lib
    HINTS "${OBS_INSTALL_DIR}/bin/64bit"
          "${OBS_INSTALL_DIR}/lib/64bit"
          "${OBS_INSTALL_DIR}/lib"
          "${OBS_SOURCE_DIR}/build/libobs/Release"
          "${OBS_SOURCE_DIR}/build/libobs/Debug"
)

if(NOT OBS_LIBRARY)
    message(FATAL_ERROR "OBS library not found. Set OBS_LIBRARY or OBS_INSTALL_DIR.")
endif()
if(NOT EXISTS "${OBS_INCLUDE_DIR}/obs.h")
    message(FATAL_ERROR "obs.h not found at ${OBS_INCLUDE_DIR}; set OBS_INCLUDE_DIR.")
endif()
if(NOT WEBSOCKETPP_INCLUDE_DIR OR NOT ASIO_INCLUDE_DIR)
    message(FATAL_ERROR
        "WebSocket++ and standalone Asio headers were not found. Set OBS_DEPS_DIR "
        "to the OBS dependency prefix containing include/websocketpp and include/asio.hpp.")
endif()

message(STATUS "Found OBS headers at ${OBS_INCLUDE_DIR}")
message(STATUS "Found OBS library at ${OBS_LIBRARY}")

include_directories(
    "${CMAKE_CURRENT_SOURCE_DIR}/include"
    "${OBS_INCLUDE_DIR}"
    "${OBS_CONFIG_INCLUDE_DIR}"
    "${OBS_W32_PTHREADS_INCLUDE_DIR}"
)

add_library(ojowaPTM-obs MODULE
    src/ojowaPTM-audio-source.cpp
    src/audio_websocket_server.cpp
    src/audio_server_manager.cpp
)

target_include_directories(ojowaPTM-obs PRIVATE
    "${WEBSOCKETPP_INCLUDE_DIR}"
    "${ASIO_INCLUDE_DIR}"
)
target_compile_definitions(ojowaPTM-obs PRIVATE
    ASIO_STANDALONE
    _WEBSOCKETPP_CPP11_STL_
)
target_link_libraries(ojowaPTM-obs PRIVATE ${OBS_LIBRARY})

set_target_properties(ojowaPTM-obs PROPERTIES
    PREFIX ""
    WINDOWS_OUTPUT_DIRECTORY "bin/64bit"
)

include(CTest)
if(BUILD_TESTING)
    add_executable(ojowaPTM-protocol-tests tests/protocol-tests.cpp)
    add_test(NAME ojowaPTM-protocol-tests COMMAND ojowaPTM-protocol-tests)

    add_executable(ojowaPTM-audio-conversion-tests
        tests/audio-conversion-tests.cpp
    )
    add_test(NAME ojowaPTM-audio-conversion-tests
        COMMAND ojowaPTM-audio-conversion-tests
    )

    add_executable(ojowaPTM-jitter-buffer-tests
        tests/jitter-buffer-tests.cpp
    )
    add_test(NAME ojowaPTM-jitter-buffer-tests
        COMMAND ojowaPTM-jitter-buffer-tests
    )
endif()

# Configure CPack with WiX template
set(CPACK_WIX_TEMPLATE "${CMAKE_CURRENT_SOURCE_DIR}/ojowaptm-obs-plugin.wxs")
set(CPACK_WIX_PATCH_PATH "${CMAKE_CURRENT_SOURCE_DIR}")

include(CPack)