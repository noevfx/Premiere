# Sonda de raizes de sincronizacao — diagnostico, roda sob demanda.
import winreg
import os
import sys

def probe(root, path, label):
    try:
        with winreg.OpenKey(root, path) as key:
            n = winreg.QueryInfoKey(key)[0]
            print(label, '-> subkeys:', n)
            for i in range(n):
                sub = winreg.EnumKey(key, i)
                print('   NS:', sub)
                try:
                    with winreg.OpenKey(key, sub + r'\UserSyncRoots') as usr:
                        j = 0
                        while True:
                            try:
                                name, value, typ = winreg.EnumValue(usr, j)
                            except OSError:
                                break
                            j += 1
                            print('      ', repr(name), '=', repr(value))
                except OSError:
                    print('       (sem UserSyncRoots)')
    except OSError as e:
        print(label, '-> ERRO', e)

sr = r'Software\Microsoft\Windows\CurrentVersion\Explorer\SyncRootManager'
probe(winreg.HKEY_CURRENT_USER, sr, 'HKCU SyncRootManager')
probe(winreg.HKEY_LOCAL_MACHINE, sr, 'HKLM SyncRootManager')

print()
print('E:\\Vero Filmes Dropbox existe?', os.path.isdir('E:\\Vero Filmes Dropbox'))
print('G:\\ existe?', os.path.isdir('G:\\'))

# Dropbox tambem grava em Software\Dropbox ou em info.db; sondar:
for path in (r'Software\Dropbox', r'Software\Dropbox\Client'):
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, path) as key:
            print(path, 'existe')
            j = 0
            while True:
                try:
                    name, value, typ = winreg.EnumValue(key, j)
                except OSError:
                    break
                j += 1
                print('   ', name, '=', repr(value)[:200])
    except OSError:
        pass
