cmake_minimum_required(VERSION 3.21)

project(QtEmbedDemo
    VERSION 0.1.0
    DESCRIPTION "Standalone Qt Widgets application used as the embedding target"
    LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

if(NOT CMAKE_BUILD_TYPE AND NOT CMAKE_CONFIGURATION_TYPES)
    set(CMAKE_BUILD_TYPE Release CACHE STRING "Build type" FORCE)
endif()

set(CMAKE_AUTOMOC ON)
set(CMAKE_AUTORCC ON)
set(CMAKE_INCLUDE_CURRENT_DIR ON)

find_package(Qt6 6.5 REQUIRED COMPONENTS Widgets OpenGL OpenGLWidgets)

qt_standard_project_setup()

set(QT_DEMO_SOURCES
    src/main.cpp
    src/main-window.cpp
    src/main-window.h
    src/gl-preview.cpp
    src/gl-preview.h
    src/native-embedding.cpp
    src/native-embedding.h
    src/control-channel.cpp
    src/control-channel.h
)

# WIN32 => /SUBSYSTEM:WINDOWS. The control channel talks to the parent process
# over the inherited standard handles with raw ReadFile/WriteFile, so no console
# is required (and none is created when the app runs standalone).
add_executable(qt-demo WIN32 ${QT_DEMO_SOURCES} resources/app.rc)

target_link_libraries(qt-demo PRIVATE Qt6::Widgets Qt6::OpenGL Qt6::OpenGLWidgets user32 dwmapi imm32)

target_compile_definitions(qt-demo PRIVATE
    UNICODE
    _UNICODE
    WIN32_LEAN_AND_MEAN
    NOMINMAX
)

if(MSVC)
    target_compile_options(qt-demo PRIVATE /W4 /permissive- /utf-8)
endif()

# A predictable output location keeps the Electron side simple in development.
set_target_properties(qt-demo PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin"
    OUTPUT_NAME "qt-demo"
)

install(TARGETS qt-demo RUNTIME DESTINATION .)
