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

# Qt 5.15 is the default: it is the kit the DFM team's toolchain pins, so the
# binary we hand them must be the one they can run and link against. Qt 6 (6.5+)
# stays supported as the fallback for development machines without Qt 5. The
# sources stick to the API shared by both versions and use QT_VERSION guards where
# the two differ (QMouseEvent::position()/globalPosition(), QWidget::nativeEvent()).
find_package(Qt5 5.15 QUIET COMPONENTS Widgets OpenGL Network)
if(Qt5_FOUND)
    set(QT_DEMO_QT_MAJOR 5)
    message(STATUS "HQDFM: using Qt5 (${Qt5_VERSION})")
else()
    find_package(Qt6 6.5 REQUIRED COMPONENTS Widgets OpenGL OpenGLWidgets Network)
    set(QT_DEMO_QT_MAJOR 6)
    message(STATUS "HQDFM: using Qt6 (${Qt6_VERSION})")
endif()

if(QT_DEMO_QT_MAJOR EQUAL 6)
    qt_standard_project_setup()
endif()

set(QT_DEMO_SOURCES
    src/main.cpp
    src/main-window.cpp
    src/main-window.h
    src/gerber-catalog.cpp
    src/gerber-catalog.h
    src/gl-preview.cpp
    src/gl-preview.h
    src/native-embedding.cpp
    src/native-embedding.h
    src/control-channel.cpp
    src/control-channel.h
    src/token-validator.cpp
    src/token-validator.h
)

# WIN32 => /SUBSYSTEM:WINDOWS. The control channel talks to the parent process
# over the inherited standard handles with raw ReadFile/WriteFile, so no console
# is required (and none is created when the app runs standalone).
add_executable(qt-demo WIN32 ${QT_DEMO_SOURCES} resources/app.rc)

if(QT_DEMO_QT_MAJOR EQUAL 6)
    target_link_libraries(qt-demo PRIVATE Qt6::Widgets Qt6::OpenGL Qt6::OpenGLWidgets
        Qt6::Network user32 dwmapi imm32 shell32)
else()
    # Qt 5 has no separate OpenGLWidgets module: QOpenGLWidget lives in QtWidgets.
    target_link_libraries(qt-demo PRIVATE Qt5::Widgets Qt5::OpenGL
        Qt5::Network user32 dwmapi imm32 shell32)
endif()

target_compile_definitions(qt-demo PRIVATE
    UNICODE
    _UNICODE
    WIN32_LEAN_AND_MEAN
    NOMINMAX
)

if(MSVC)
    target_compile_options(qt-demo PRIVATE /W4 /permissive- /utf-8)
    if(QT_DEMO_QT_MAJOR EQUAL 5 AND MSVC_VERSION GREATER_EQUAL 1950)
        # MSVC 14.50+ 的 STL 删掉了 Qt 5.15 头文件仍在引用的 stdext 迭代器工具，
        # 强制包含兼容头把等价实现补回去，这样新工具集也能编译 Qt 5.15。
        target_compile_options(qt-demo PRIVATE
            "/FI${CMAKE_CURRENT_SOURCE_DIR}/src/msvc-stdext-compat.h")
    endif()
endif()

# A predictable output location keeps the Electron side simple in development.
# The target stays `qt-demo` (CMake target names, ninja rules and the IDE project
# keep working), but the file on disk is the product name the DFM team double-clicks.
set_target_properties(qt-demo PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin"
    OUTPUT_NAME "HQDFM"
)

install(TARGETS qt-demo RUNTIME DESTINATION .)
