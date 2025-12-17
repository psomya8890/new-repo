import { readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { cwd } from 'node:process'
import { isDeepStrictEqual } from 'node:util'
import { sep } from 'path'
import importFresh from '@activepieces/import-fresh-webpack'
import { Piece, PieceMetadata, pieceTranslation } from '@activepieces/pieces-framework'
import { extractPieceFromModule } from '@activepieces/shared'
import chalk from 'chalk'
import clearModule from 'clear-module'
import { FastifyBaseLogger } from 'fastify'
import { exceptionHandler } from '../exception-handler'
import { ApLock, memoryLock } from '../memory-lock'

const pieceCache: Record<string, PieceMetadata | null> = {}
const pieceDependenciesCacheFilePath = join(cwd(), 'cache', 'piece-dependencies.json')

export const filePiecesUtils = (packages: string[], log: FastifyBaseLogger) => {
    async function findAllPiecesFolder(folderPath: string): Promise<string[]> {
        const paths: string[] = []
        const files = await readdir(folderPath)

        const ignoredFiles = ['node_modules', 'dist', 'framework', 'common', 'common-ai']
        for (const file of files) {
            const filePath = join(folderPath, file)
            const fileStats = await stat(filePath)
            if (
                fileStats.isDirectory() &&
                !ignoredFiles.includes(file)
            ) {
                paths.push(...(await findAllPiecesFolder(filePath)))
            }
            else if (file === 'package.json') {
                paths.push(folderPath)
            }
        }
        return paths
    }

    async function getPackageNameFromFolderPath(folderPath: string): Promise<string> {
        const packageJson = await readFile(join(folderPath, 'package.json'), 'utf-8').then(JSON.parse)
        return packageJson.name
    }

    async function getProjectJsonFromFolderPath(folderPath: string): Promise<string> {
        return join(folderPath, 'project.json')
    }

    async function getPieceDependencies(folderPath: string): Promise<Record<string, string> | null> {
        try {
            const packageJson =  await readFile(join(folderPath, 'package.json'), 'utf-8').then(JSON.parse)
            if (!packageJson.dependencies) {
                return null
            }
            return packageJson.dependencies
        }
        catch (e) {
            return null
        }
    }

    async function cachePieceDependencies(pieceName: string, dependencies: Record<string, string>): Promise<void> {
        let currentCache: Record<string, Record<string, string>> = {}
        try {
            currentCache = await readFile(pieceDependenciesCacheFilePath, 'utf-8').then(JSON.parse)
        }
        catch (e) {
            const err = e as { code: string } 
            if (!err.code || err.code !== 'ENOENT') { // json parse error
                log.error({
                    name: 'cachePieceDependencies',
                    message: JSON.stringify(e),
                }, 'Error getting cached piece dependencies')
            }
        }

        await writeFile(pieceDependenciesCacheFilePath, JSON.stringify({
            ...currentCache,
            [pieceName]: dependencies,
        }), 'utf-8')
    }

    async function getCachedPieceDependencies(pieceName: string): Promise<Record<string, string> | null> {
        let currentCache: Record<string, Record<string, string>> = {}
        try {
            currentCache = await readFile(pieceDependenciesCacheFilePath, 'utf-8').then(JSON.parse)
        }
        catch (e) {
            const err = e as { code: string } 
            if (!err.code || err.code !== 'ENOENT') { // Only log if it's not a "file not found" error
                log.error({
                    name: 'getCachedPieceDependencies',
                    message: JSON.stringify(e),
                }, 'Error getting cached piece dependencies')
            }
            return null
        }
        return currentCache[pieceName] ?? null
    }

    async  function checkPieceDependenciesUpdated(folderPath: string, pieceName: string): Promise<boolean> {
        const cachedDependencies = await getCachedPieceDependencies(pieceName)
        const pieceDependencies = await getPieceDependencies(folderPath)
        return !isDeepStrictEqual(cachedDependencies, pieceDependencies)
    }

    async function installPiecesDependencies(packageNames: string[], cmdRunner: (cmd: string) => Promise<void>): Promise<void> {
        const deps = new Set<string>()
        let shouldIntall = false // if there is at least one package with updated deps install should be called

        for (const packageName of packageNames) {
            const folderPath = await findPieceDirectoryByFolderName(packageName)
            if (!folderPath) continue

            const pieceDependencies = await getPieceDependencies(folderPath)
            if (!pieceDependencies) continue

            Object.keys(pieceDependencies).forEach((key) => deps.add(`${key}@${pieceDependencies[key as keyof typeof pieceDependencies]}`))

            const isDependenciesUpdated = await checkPieceDependenciesUpdated(folderPath, packageName)
            if (!isDependenciesUpdated) continue

            await cachePieceDependencies(packageName, pieceDependencies)
            shouldIntall = true
        }

        if (shouldIntall && deps.size > 0) {
            log.info(chalk.yellow(`Installing Pieces Dependencies: ${Array.from(deps).join(' ')}`))
            await cmdRunner(`npm install ${Array.from(deps).join(' ')} --no-save`)
            return
        }

        if (deps.size > 0) {
            log.info(chalk.yellow(`Skipped installation of Pieces Dependencies: ${Array.from(deps).join(' ')}`))
        }
    }

    async function findDirectoryByPackageName(packageName: string): Promise<string | null> {
        // Load from source packages directory for development
        const paths = await findAllPiecesFolder(resolve(cwd(), 'packages', 'pieces', 'community'))
        for (const path of paths) {
            try {
                const packageJsonName = await getPackageNameFromFolderPath(path)
                if (packageJsonName === packageName) {
                    return path
                }
            }
            catch (e) {
                log.error({
                    name: 'findDirectoryByPackageName',
                    message: JSON.stringify(e),
                }, 'Error finding directory by package name')
            }
        }
        return null
    }

    async function findAllPiecesDirectoryInSource(): Promise<string[]> {
        const piecesPath = resolve(cwd(), 'packages', 'pieces')
        const paths = await findAllPiecesFolder(piecesPath)
        return paths
    }

    async function findPieceDirectoryByFolderName(pieceName: string): Promise<string | null> {
        const piecesPath = await findAllPiecesDirectoryInSource()
        const piecePath = piecesPath.find((p) => p.endsWith(sep + pieceName))
        return piecePath ?? null
    }

    async function findAllPieces(): Promise<PieceMetadata[]> {
        // Load pieces from both dist (compiled) and source (TypeScript)
        // This ensures all pieces are loaded even if not all are built
        const distPiecesPath = resolve(cwd(), 'dist', 'packages', 'pieces', 'community')
        const sourcePiecesPath = resolve(cwd(), 'packages', 'pieces', 'community')
        
        // Get all piece paths from source (source has all pieces)
        let allSourcePaths: string[] = []
        try {
            allSourcePaths = await findAllPiecesFolder(sourcePiecesPath)
            log.info({ 
                name: 'findAllPieces', 
                message: `Found ${allSourcePaths.length} piece directories in source`,
                sourcePath: sourcePiecesPath
            })
        } catch (error) {
            log.warn({ 
                name: 'findAllPieces', 
                message: `Could not read source pieces directory: ${sourcePiecesPath}`,
                error: error instanceof Error ? error.message : String(error)
            })
        }
        
        // Filter by packages if specified (from AP_DEV_PIECES)
        const sourcePaths = packages && packages.length > 0
            ? allSourcePaths.filter(p => {
                const folderName = p.split(sep).pop() || p.split('/').pop() || ''
                return packages.some(packageName => folderName === packageName || p.includes(packageName))
            })
            : allSourcePaths
        
        if (packages && packages.length > 0) {
            log.info({ 
                name: 'findAllPieces', 
                message: `Filtered to ${sourcePaths.length} pieces based on AP_DEV_PIECES: ${packages.join(', ')}`,
                requestedPackages: packages
            })
        } else {
            log.info({ 
                name: 'findAllPieces', 
                message: `Loading all ${sourcePaths.length} pieces (AP_DEV_PIECES not set or empty)`
            })
        }
        
        // Get piece paths from dist (only built pieces exist here)
        let distPaths: string[] = []
        try {
            await stat(distPiecesPath)
            distPaths = await findAllPiecesFolder(distPiecesPath)
        } catch {
            // Dist doesn't exist, that's okay - we'll load from source
        }
        
        // Create a map of piece names to their dist paths for quick lookup
        const distPathMap = new Map<string, string>()
        for (const distPath of distPaths) {
            const folderName = distPath.split(sep).pop() || distPath.split('/').pop() || ''
            if (folderName) {
                distPathMap.set(folderName, distPath)
            }
        }
        
        // Extract folder names for dependency installation
        const pieceFolderNames: string[] = []
        for (const sourcePath of sourcePaths) {
            const folderName = sourcePath.split(sep).pop() || sourcePath.split('/').pop() || ''
            if (folderName) {
                pieceFolderNames.push(folderName)
            }
        }
        
        // Install dependencies for all pieces before loading (only if needed, with timeout)
        if (pieceFolderNames.length > 0) {
            try {
                log.info({ 
                    name: 'findAllPieces', 
                    message: `Checking and installing dependencies for ${pieceFolderNames.length} pieces...` 
                })
                
                // Add timeout to prevent hanging (5 minutes max)
                const installPromise = installPiecesDependencies(pieceFolderNames, async (cmd: string) => {
                    const { exec } = await import('child_process')
                    const { promisify } = await import('util')
                    const execAsync = promisify(exec)
                    await execAsync(cmd, { cwd: cwd(), timeout: 300000 }) // 5 minute timeout
                })
                
                const timeoutPromise = new Promise((_, reject) => 
                    setTimeout(() => reject(new Error('Dependency installation timeout after 5 minutes')), 300000)
                )
                
                await Promise.race([installPromise, timeoutPromise])
                log.info({ 
                    name: 'findAllPieces', 
                    message: `Dependency installation completed` 
                })
            } catch (installError) {
                log.warn({ 
                    name: 'findAllPieces', 
                    message: 'Failed to install piece dependencies or timeout reached, continuing with piece loading anyway',
                    error: installError instanceof Error ? installError.message : String(installError)
                })
                // Continue loading pieces even if dependency installation fails
            }
        }
        
        // Load pieces in parallel: try dist first, fallback to source
        const loadPieceWithFallback = async (sourcePath: string): Promise<{ piece: PieceMetadata | null, folderName: string }> => {
            const folderName = sourcePath.split(sep).pop() || sourcePath.split('/').pop() || ''
            if (!folderName) {
                return { piece: null, folderName: '' }
            }
            
            // Try to load from dist first (if available), otherwise from source
            const distPath = distPathMap.get(folderName)
            const pathToLoad = distPath || sourcePath
            
            try {
                const piece = await loadPieceFromFolder(pathToLoad)
                return { piece, folderName }
            } catch (error) {
                // If loading from dist failed, try source as fallback
                if (distPath && pathToLoad === distPath) {
                    try {
                        const piece = await loadPieceFromFolder(sourcePath)
                        if (piece) {
                            log.debug({ 
                                name: 'findAllPieces', 
                                message: `Loaded ${folderName} from source (dist failed)` 
                            })
                        }
                        return { piece, folderName }
                    } catch (sourceError) {
                        log.error({ 
                            name: 'findAllPieces', 
                            message: `Failed to load piece ${folderName} from both dist and source`,
                            distError: error instanceof Error ? error.message : String(error),
                            sourceError: sourceError instanceof Error ? sourceError.message : String(sourceError)
                        })
                        return { piece: null, folderName }
                    }
                } else {
                    log.error({ 
                        name: 'findAllPieces', 
                        message: `Failed to load piece ${folderName}`,
                        error: error instanceof Error ? error.message : String(error)
                    })
                    return { piece: null, folderName }
                }
            }
        }
        
        // Load pieces in batches to avoid overwhelming the system
        const BATCH_SIZE = 10 // Load 10 pieces at a time
        const pieces: PieceMetadata[] = []
        const failedPieces: string[] = []
        
        log.info({ 
            name: 'findAllPieces', 
            message: `Starting to load ${sourcePaths.length} pieces in batches of ${BATCH_SIZE}` 
        })
        
        for (let i = 0; i < sourcePaths.length; i += BATCH_SIZE) {
            const batch = sourcePaths.slice(i, i + BATCH_SIZE)
            const batchNumber = Math.floor(i / BATCH_SIZE) + 1
            const totalBatches = Math.ceil(sourcePaths.length / BATCH_SIZE)
            
            try {
                const loadResults = await Promise.all(batch.map(loadPieceWithFallback))
                
                for (const result of loadResults) {
                    if (result.piece) {
                        pieces.push(result.piece)
                    } else if (result.folderName) {
                        failedPieces.push(result.folderName)
                    }
                }
                
                log.info({ 
                    name: 'findAllPieces', 
                    message: `Batch ${batchNumber}/${totalBatches} completed: ${pieces.length} loaded, ${failedPieces.length} failed so far` 
                })
            } catch (batchError) {
                log.error({ 
                    name: 'findAllPieces', 
                    message: `Error loading batch ${batchNumber}/${totalBatches}`,
                    error: batchError instanceof Error ? batchError.message : String(batchError)
                })
                // Continue with next batch even if this one fails
            }
        }
        
        if (failedPieces.length > 0) {
            log.warn({ 
                name: 'findAllPieces', 
                message: `Failed to load ${failedPieces.length} pieces: ${failedPieces.slice(0, 20).join(', ')}${failedPieces.length > 20 ? ` and ${failedPieces.length - 20} more` : ''}` 
            })
        }
        
        log.info({ 
            name: 'findAllPieces', 
            message: `Completed loading: ${pieces.length} pieces successfully (${failedPieces.length} failed out of ${sourcePaths.length} total)` 
        })
        
        return pieces
    }

    async function loadPiecesFromFolder(folderPath: string): Promise<PieceMetadata[]> {
        try {
            // Check if the directory exists first
            try {
                await stat(folderPath)
            } catch (error) {
                const err = error as NodeJS.ErrnoException
                if (err.code === 'ENOENT') {
                    log.error({ 
                        name: 'FilePieceMetadataService#loadPiecesFromFolder',
                        message: `Pieces directory not found: ${folderPath}`,
                        hint: 'Run "npm run build:pieces" to compile pieces first'
                    })
                    return []
                }
                throw error
            }

            const allPaths = await findAllPiecesFolder(folderPath)
            // If packages is empty or not defined, load all pieces. Otherwise, filter by package names
            const paths = packages && packages.length > 0 
                ? allPaths.filter(p => packages.some(packageName => p.includes(packageName)))
                : allPaths
            
            log.info({ 
                name: 'FilePieceMetadataService#loadPiecesFromFolder',
                message: `Found ${paths.length} piece directories to load`,
                folderPath
            })
            
            const pieces = await Promise.all(paths.map((p) => loadPieceFromFolder(p)))
            const loadedPieces = pieces.filter((p): p is PieceMetadata => p !== null)
            
            log.info({ 
                name: 'FilePieceMetadataService#loadPiecesFromFolder',
                message: `Successfully loaded ${loadedPieces.length} pieces`
            })
            
            return loadedPieces
        }
        catch (e) {
            const err = e as Error
            log.warn({ name: 'FilePieceMetadataService#loadPiecesFromFolder', message: err.message, stack: err.stack })
            return []
        }
    }

    async function loadPieceFromFolder(
        folderPath: string,
    ): Promise<PieceMetadata | null> {
        let lock: ApLock | undefined
        try {
            if (folderPath in pieceCache && pieceCache[folderPath]) {
                return pieceCache[folderPath]
            }

            lock = await memoryLock.acquire(`piece_cache_${folderPath}`, 60000)
            if (folderPath in pieceCache && pieceCache[folderPath]) {
                return pieceCache[folderPath]
            }

            // Determine if we're loading from dist (compiled) or source (TypeScript)
            const isDist = folderPath.includes(sep + 'dist' + sep) || folderPath.includes('/dist/')
            const indexPath = resolve(folderPath, 'src', 'index')
            clearModule(indexPath)
            const packageJson = await importFresh<Record<string, string>>(
                resolve(folderPath, 'package.json'),
            )
            
            // Try different path variations based on whether we're loading from dist or source
            let module: Record<string, unknown> | null = null
            let lastError: Error | null = null
            
            // If loading from dist, try .js first (compiled files), otherwise try .ts first (source files)
            const pathVariations = isDist
                ? [
                    `${indexPath}.js`,
                    indexPath,
                ]
                : [
                    `${indexPath}.ts`,
                    indexPath,
                    `${indexPath}.js`,
                ]
            
            log.debug({ 
                name: 'loadPieceFromFolder', 
                message: `Loading piece from ${folderPath}`, 
                isDist, 
                indexPath, 
                pathVariations 
            })
            
            for (const pathToTry of pathVariations) {
                try {
                    module = await importFresh<Record<string, unknown>>(pathToTry)
                    if (module) {
                        log.debug({ 
                            name: 'loadPieceFromFolder', 
                            message: `Successfully loaded piece from ${pathToTry}` 
                        })
                        break
                    }
                } catch (err) {
                    lastError = err as Error
                    log.debug({ 
                        name: 'loadPieceFromFolder', 
                        message: `Failed to load from ${pathToTry}`, 
                        error: (err as Error).message 
                    })
                    // Continue to next path variation
                    continue
                }
            }
            
            if (!module) {
                const errorMsg = `Could not load piece from ${indexPath}. Tried: ${pathVariations.join(', ')}. Last error: ${lastError?.message || 'unknown'}`
                log.error({ name: 'loadPieceFromFolder', message: errorMsg, folderPath, isDist })
                throw lastError || new Error(errorMsg)
            }

            const { name: pieceName, version: pieceVersion } = packageJson
            const piece = extractPieceFromModule<Piece>({
                module,
                pieceName,
                pieceVersion,
            })
            const originalMetadata = piece.metadata()
            const i18n = await pieceTranslation.initializeI18n(folderPath)
            const metadata: PieceMetadata = {
                ...originalMetadata,
                name: pieceName,
                version: pieceVersion,
                authors: piece.authors,
                directoryPath: folderPath,
                i18n,
            }

            pieceCache[folderPath] = metadata
            
            log.info({ 
                name: 'loadPieceFromFolder', 
                message: `Successfully loaded and returning piece: ${pieceName}@${pieceVersion}`,
                actionsCount: Object.keys(originalMetadata.actions || {}).length,
                triggersCount: Object.keys(originalMetadata.triggers || {}).length,
            })
            
            return metadata

        }
        catch (ex) {
            pieceCache[folderPath] = null
            exceptionHandler.handle(ex, log)
            log.error({ 
                name: 'loadPieceFromFolder', 
                message: `Failed to load piece from ${folderPath}`,
                error: ex instanceof Error ? ex.message : String(ex)
            })
            return null
        }
        finally {
            if (lock) {
                await lock.release()
            }
        }
    }

    async function clearPieceCache(packageName: string): Promise<void> {
        const directoryPath = await findDirectoryByPackageName(packageName)
        if (directoryPath && directoryPath in pieceCache) {
            pieceCache[directoryPath] = null
        }
    }

    return {
        findAllPiecesFolder,
        findDirectoryByPackageName,
        findPieceDirectoryByFolderName,
        findAllPieces,
        clearPieceCache,
        getPackageNameFromFolderPath,
        getProjectJsonFromFolderPath,
        installPiecesDependencies,
    }
}
