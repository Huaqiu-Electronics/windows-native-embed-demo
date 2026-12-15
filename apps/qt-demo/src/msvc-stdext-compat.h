// MSVC 14.50（VS 2026，_MSC_VER 1950）起，STL 移除了
// stdext::make_checked_array_iterator / make_unchecked_array_iterator，
// 但 Qt 5.15 的 qcompilerdetection.h 仍把 QT_MAKE_CHECKED_ARRAY_ITERATOR 等
// 宏映射到这些函数，导致用新工具集编译时所有 Qt 头文件都报 "stdext 未声明"。
//
// 本文件由 CMake 通过 /FI 强制包含在每个翻译单元最前面，只补出 Qt 需要的那两个
// 函数模板：它们用于 MSVC 的迭代器安全检查，等价实现直接返回原指针即可。
#pragma once

#if defined(_MSC_VER) && _MSC_VER >= 1950

#include <cstddef>

namespace stdext {

template <class T>
inline T *make_checked_array_iterator(T *pointer, std::size_t) noexcept
{
    return pointer;
}

template <class T>
inline T *make_unchecked_array_iterator(T *pointer) noexcept
{
    return pointer;
}

} // namespace stdext

#endif // _MSC_VER >= 1950
