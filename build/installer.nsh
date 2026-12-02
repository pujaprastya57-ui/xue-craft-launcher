; 统一安装目录结构：<盘符>:\xclcore\xue Craft launcher
; 数据目录：<盘符>:\xclcore\xueCraft（由启动器自动创建，与程序目录互为兄弟）
;
; electron-builder 的安装模式页会在 preInit 之后用注册表里的 InstallLocation
; 重新决定 $INSTDIR，因此这里不能直接改 $INSTDIR：先把期望的默认安装路径写入
; 注册表（升级时沿用原安装盘符，全新安装时使用系统用户目录所在盘符），
; 后续 initMultiUser 读取 InstallLocation 时就会得到统一后的路径。
!macro preInit
  Push $0
  Push $1
  Push $2

  ; 读取旧版安装位置（64 位视图优先，失败再看 32 位视图）
  SetRegView 64
  ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $0 == ""
    SetRegView 32
    ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${EndIf}
  ${If} $0 == ""
    ReadRegStr $0 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${EndIf}

  ; 没有历史安装记录时，使用系统用户目录所在盘符
  ${If} $0 == ""
    StrCpy $0 $LOCALAPPDATA
  ${EndIf}

  ; 取盘符（形如 "H:"），非本地路径则退回系统盘
  StrCpy $1 $0 1
  StrCpy $2 $0 1 1
  ${If} $2 != ":"
    StrCpy $1 $LOCALAPPDATA 1
  ${EndIf}
  StrCpy $0 "$1:\xclcore\xue Craft launcher"

  SetRegView 64
  WriteRegExpandStr HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation "$0"
  WriteRegExpandStr HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation "$0"

  Pop $2
  Pop $1
  Pop $0
!macroend

; 卸载时询问是否一并删除账号、存档与游戏数据。
; 数据目录位于安装盘根目录的 xclcore\xueCraft，不在 $INSTDIR 内，
; 默认卸载器不会删除，因此这里显式清理。
; 注意：覆盖安装/自动更新会以静默方式调用卸载器，此时必须保留数据。
!macro customUnInstall
  ; 静默卸载（升级、覆盖安装）绝不删除用户数据
  IfSilent xue_uninstall_done

  MessageBox MB_YESNO|MB_ICONEXCLAMATION \
    "是否同时删除账号、存档、Mod、光影、资源包与游戏数据？$\r$\n$\r$\n选择「是」将彻底清空且无法恢复；选择「否」将保留数据，方便以后重装继续使用。" \
    IDYES xue_uninstall_delete_data
  Goto xue_uninstall_done

xue_uninstall_delete_data:
  ; 安装盘根目录：<盘符>:\xclcore
  StrCpy $0 $INSTDIR 1
  StrCpy $1 "$0:\xclcore"
  ; 当前数据目录与安装目录冲突时的备用数据目录
  RMDir /r "$1\xueCraft"
  RMDir /r "$1\xueCraft-data"
  ; 兼容旧版本放在安装目录内的数据
  RMDir /r "$INSTDIR\data"
  RMDir /r "$INSTDIR\xueCraft"
  ; 安装盘不可写时的回退数据目录
  RMDir /r "$APPDATA\xueCraft-data"
  RMDir /r "$APPDATA\xue Craft launcher"
  ; xclcore 为空时一并删除
  RMDir "$1"

xue_uninstall_done:
!macroend
