#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
准备 Nyxian 0.11.4 汉化构建环境：
- 使用官方 0.11.4 IPA 里已经编译好的 CoreCompiler.framework（省掉 5~6 小时的 LLVM/Swift 编译）
- 用源码里的公开头文件 + modulemap 让 App/MDK 能 import CoreCompiler
- 修改 Xcode 工程：移除 CoreCompiler 目标及其依赖，链接预编译框架
用法: prepare_nyxian_0114.py <nyxian-src-root> <official-0.11.4.ipa>
"""
import os, sys, re, zipfile, shutil

def main():
    if len(sys.argv) < 3:
        print('usage: prepare_nyxian_0114.py <src root> <official ipa>'); sys.exit(1)
    root, ipa = os.path.abspath(sys.argv[1]), os.path.abspath(sys.argv[2])
    fw = os.path.join(root, 'Prebuilt', 'CoreCompiler.framework')
    if os.path.exists(fw):
        shutil.rmtree(fw)
    os.makedirs(fw, exist_ok=True)

    prefix = 'Payload/Nyxian.app/Frameworks/CoreCompiler.framework/'
    with zipfile.ZipFile(ipa) as z:
        for n in z.namelist():
            if not n.startswith(prefix):
                continue
            rel = n[len(prefix):]
            if not rel:
                continue
            dst = os.path.join(fw, rel)
            if n.endswith('/'):
                os.makedirs(dst, exist_ok=True)
            else:
                os.makedirs(os.path.dirname(dst), exist_ok=True)
                with z.open(n) as src, open(dst, 'wb') as out:
                    shutil.copyfileobj(src, out)
                if rel in ('CoreCompiler',) or rel.startswith('Frameworks/'):
                    os.chmod(dst, 0o755)
    if not os.path.exists(os.path.join(fw, 'CoreCompiler')):
        raise SystemExit('official IPA 里没有找到 CoreCompiler 可执行文件')

    # 公开头文件（排除依赖 LLVM 头文件的私有头）
    headers = os.path.join(fw, 'Headers')
    os.makedirs(headers, exist_ok=True)
    src_cc = os.path.join(root, 'Frameworks', 'CoreCompiler')
    for dp, _, fs in os.walk(src_cc):
        for f in fs:
            if not f.endswith('.h') or f == 'CCUtilsPrivate.h':
                continue
            shutil.copy2(os.path.join(dp, f), os.path.join(headers, f))
    modules = os.path.join(fw, 'Modules')
    os.makedirs(modules, exist_ok=True)
    open(os.path.join(modules, 'module.modulemap'), 'w').write(
        'framework module CoreCompiler {\n'
        '    umbrella header "CoreCompiler.h"\n'
        '    export *\n'
        '    module * { export * }\n'
        '}\n'
    )

    # 补上原本由 CoreCompiler 的 Swift 源码提供的 Codable conformance
    compat = os.path.join(root, 'Nyxian', 'UI', 'CoreCompilerCompat.swift')
    open(compat, 'w', encoding='utf-8').write('''import Foundation
import CoreCompiler

extension CCDiagnosticLevel: Codable {}
extension CCFileType: Codable {}
extension CCJobType: Codable {}
extension CCDriverType: Codable {}
extension CCDiagnosticType: Codable {}
''')

    pbx_path = os.path.join(root, 'Nyxian.xcodeproj', 'project.pbxproj')
    s = open(pbx_path, encoding='utf-8').read()
    core_id = '86DCC2592FA5209600973169'
    core_fileref = '86DCC25A2FA5209600973169'
    # 1) 改 CoreCompiler.framework 文件引用指向预编译目录
    old_ref = re.search(r'[ \t]*' + core_fileref + r' /\* CoreCompiler\.framework \*/ = \{isa = PBXFileReference;[^\n]*\};', s)
    if not old_ref:
        raise SystemExit('找不到 CoreCompiler.framework 文件引用')
    s = s.replace(old_ref.group(0), '\t\t' + core_fileref + ' /* CoreCompiler.framework */ = {isa = PBXFileReference; explicitFileType = wrapper.framework; includeInIndex = 0; path = Prebuilt/CoreCompiler.framework; sourceTree = SOURCE_ROOT; };')
    # 2) 删除所有依赖 CoreCompiler 目标的 PBXTargetDependency 以及它们从 dependencies 列表里的引用
    dep_ids = []
    for m in re.finditer(r'([A-F0-9]{24}) /\* PBXTargetDependency \*/ = \{\s*isa = PBXTargetDependency;(.*?)\n\t\t\};', s, re.S):
        if 'target = ' + core_id + ' ' in m.group(2):
            dep_ids.append(m.group(1))
    for did in dep_ids:
        # remove block
        s = re.sub(r'[ \t]*' + did + r' /\* PBXTargetDependency \*/ = \{.*?\n\t\t\};\n', '', s, flags=re.S)
        # remove from dependency lists
        s = re.sub(r'[ \t]*' + did + r' /\* PBXTargetDependency \*/,\n', '', s)
    # 3) 从 PBXProject targets 列表移除 CoreCompiler
    s = re.sub(r'[ \t]*' + core_id + r' /\* CoreCompiler \*/,\n', '', s, count=1)
    # 4) 从 PBXNativeTarget section 移除 CoreCompiler target 块
    s = re.sub(r'[ \t]*' + core_id + r' /\* CoreCompiler \*/ = \{\s*isa = PBXNativeTarget;.*?\n\t\t\};\n', '', s, count=1, flags=re.S)
    if 'isa = PBXNativeTarget' not in s:
        raise SystemExit('pbxproj 修改异常')
    open(pbx_path, 'w', encoding='utf-8').write(s)

    # 让所有 target 都能找到 Prebuilt/CoreCompiler.framework 及其 modulemap
    xcconfig_path = os.path.join(root, 'Config.xcconfig')
    xc = open(xcconfig_path, encoding='utf-8').read()
    line = 'FRAMEWORK_SEARCH_PATHS = $(inherited) $(SRCROOT)/Prebuilt\n'
    if '$(SRCROOT)/Prebuilt' not in xc:
        xc = xc.rstrip() + '\n' + line
        open(xcconfig_path, 'w', encoding='utf-8').write(xc)
    print('prepared CoreCompiler.framework ->', fw)
    print('removed deps:', dep_ids)

if __name__ == '__main__':
    main()
