#include <windows.h>
#include <dxgi1_6.h>
#include <wrl/client.h>
#include <ffx_api/dx12/ffx_api_dx12.h>
#include <ffx_api/ffx_framegeneration.h>
#include <fcntl.h>
#include <io.h>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <stdexcept>
#include <string>
#include <vector>

using Microsoft::WRL::ComPtr;

static void check(HRESULT result, const char* operation) {
    if (FAILED(result)) throw std::runtime_error(std::string(operation) + " HRESULT " + std::to_string(result));
}
static void checkedFfx(ffxReturnCode_t result, const char* operation) {
    if (result) throw std::runtime_error(std::string(operation) + " FFX " + std::to_string(result));
}
template<class Function>
static Function symbol(HMODULE library, const char* name) {
    auto address = GetProcAddress(library, name);
    if (!address) throw std::runtime_error(name);
    return reinterpret_cast<Function>(address);
}

struct Gpu {
    ComPtr<ID3D12Device> device;
    ComPtr<ID3D12CommandQueue> queue;
    ComPtr<ID3D12GraphicsCommandList> list;
    ComPtr<ID3D12CommandAllocator> allocator;
    ComPtr<ID3D12Fence> fence;
    UINT64 serial = 0;

    Gpu() {
        ComPtr<IDXGIFactory6> factory;
        ComPtr<IDXGIAdapter1> adapter;
        check(CreateDXGIFactory1(IID_PPV_ARGS(&factory)), "factory");
        check(factory->EnumAdapterByGpuPreference(0, DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE, IID_PPV_ARGS(&adapter)), "adapter");
        check(D3D12CreateDevice(adapter.Get(), D3D_FEATURE_LEVEL_12_0, IID_PPV_ARGS(&device)), "device");
        D3D12_COMMAND_QUEUE_DESC desc{};
        check(device->CreateCommandQueue(&desc, IID_PPV_ARGS(&queue)), "queue");
        check(device->CreateCommandAllocator(desc.Type, IID_PPV_ARGS(&allocator)), "allocator");
        check(device->CreateCommandList(0, desc.Type, allocator.Get(), nullptr, IID_PPV_ARGS(&list)), "list");
        check(device->CreateFence(0, D3D12_FENCE_FLAG_NONE, IID_PPV_ARGS(&fence)), "fence");
    }
    void submit() {
        check(list->Close(), "close");
        ID3D12CommandList* submitted[] = {list.Get()};
        queue->ExecuteCommandLists(1, submitted);
        check(queue->Signal(fence.Get(), ++serial), "signal");
        check(fence->SetEventOnCompletion(serial, nullptr), "wait");
        check(device->GetDeviceRemovedReason(), "GPU completion");
        check(allocator->Reset(), "allocator reset");
        check(list->Reset(allocator.Get(), nullptr), "list reset");
    }
    ComPtr<ID3D12Resource> allocate(D3D12_RESOURCE_DESC desc, D3D12_HEAP_TYPE heapType, D3D12_RESOURCE_STATES state) {
        D3D12_HEAP_PROPERTIES heap{};
        heap.Type = heapType;
        heap.CreationNodeMask = heap.VisibleNodeMask = 1;
        ComPtr<ID3D12Resource> resource;
        check(device->CreateCommittedResource(&heap, D3D12_HEAP_FLAG_NONE, &desc, state, nullptr, IID_PPV_ARGS(&resource)), "resource");
        return resource;
    }
    void transition(ID3D12Resource* resource, D3D12_RESOURCE_STATES before, D3D12_RESOURCE_STATES after) {
        D3D12_RESOURCE_BARRIER barrier{};
        barrier.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
        barrier.Transition = {resource, D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES, before, after};
        list->ResourceBarrier(1, &barrier);
    }
};

struct Image {
    ComPtr<ID3D12Resource> texture, staging;
    D3D12_TEXTURE_COPY_LOCATION image{}, transfer{};
    UINT64 rowBytes;
    UINT rows;
    Image(Gpu& gpu, UINT width, UINT height, DXGI_FORMAT format, bool output) {
        D3D12_RESOURCE_DESC desc{};
        desc.Dimension = D3D12_RESOURCE_DIMENSION_TEXTURE2D;
        desc.Width = width;
        desc.Height = height;
        desc.Format = format;
        desc.MipLevels = desc.DepthOrArraySize = desc.SampleDesc.Count = 1;
        desc.Flags = output ? D3D12_RESOURCE_FLAG_ALLOW_UNORDERED_ACCESS : D3D12_RESOURCE_FLAG_NONE;
        texture = gpu.allocate(desc, D3D12_HEAP_TYPE_DEFAULT, output ? D3D12_RESOURCE_STATE_UNORDERED_ACCESS : D3D12_RESOURCE_STATE_NON_PIXEL_SHADER_RESOURCE);
        transfer.Type = D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT;
        UINT64 bytes;
        gpu.device->GetCopyableFootprints(&desc, 0, 1, 0, &transfer.PlacedFootprint, &rows, &rowBytes, &bytes);
        desc.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
        desc.Height = 1;
        desc.Width = bytes;
        desc.Format = DXGI_FORMAT_UNKNOWN;
        desc.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
        desc.Flags = D3D12_RESOURCE_FLAG_NONE;
        staging = gpu.allocate(desc, output ? D3D12_HEAP_TYPE_READBACK : D3D12_HEAP_TYPE_UPLOAD, output ? D3D12_RESOURCE_STATE_COPY_DEST : D3D12_RESOURCE_STATE_GENERIC_READ);
        image.pResource = texture.Get();
        transfer.pResource = staging.Get();
    }
    bool streamRows(bool output) {
        std::vector<unsigned char> packed(rowBytes * rows);
        if (!output) {
            size_t received = fread(packed.data(), 1, packed.size(), stdin);
            if (!received && feof(stdin)) return false;
            if (received != packed.size()) throw std::runtime_error("truncated input");
        }
        unsigned char* mapped;
        check(staging->Map(0, nullptr, reinterpret_cast<void**>(&mapped)), "map");
        for (UINT row = 0; row < rows; ++row) {
            auto linear = packed.data() + row * rowBytes;
            auto padded = mapped + size_t(row) * transfer.PlacedFootprint.Footprint.RowPitch;
            if (output) memcpy(linear, padded, rowBytes);
            else memcpy(padded, linear, rowBytes);
        }
        staging->Unmap(0, nullptr);
        if (output && (fwrite(packed.data(), 1, packed.size(), stdout) != packed.size() || fflush(stdout))) throw std::runtime_error("output write");
        return true;
    }
};

int wmain(int argc, wchar_t** argv) {
    try {
        const bool tagged = argc == 6 && std::wstring(argv[5]) == L"--per-frame-reset";
        if (argc != 5 && !tagged) throw std::runtime_error("reference-dx12 SDK_DLL WIDTH HEIGHT SOURCE_FPS [--per-frame-reset]");
        const int width = std::stoi(argv[2]), height = std::stoi(argv[3]);
        const float fps = std::stof(argv[4]);
        if (width <= 0 || height <= 0 || width > 8192 || height > 8192 || !(fps > 0 && fps <= 1000)) throw std::runtime_error("invalid video format");
        _setmode(_fileno(stdin), _O_BINARY);
        _setmode(_fileno(stdout), _O_BINARY);
        auto dll = LoadLibraryExW(std::filesystem::absolute(argv[1]).c_str(), nullptr, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32);
        if (!dll) throw std::runtime_error("load SDK");
        auto create = symbol<decltype(&ffxCreateContext)>(dll, "ffxCreateContext");
        auto destroy = symbol<decltype(&ffxDestroyContext)>(dll, "ffxDestroyContext");
        auto configure = symbol<decltype(&ffxConfigure)>(dll, "ffxConfigure");
        auto dispatch = symbol<decltype(&ffxDispatch)>(dll, "ffxDispatch");
        auto query = symbol<decltype(&ffxQuery)>(dll, "ffxQuery");
        Gpu gpu;
        ffxCreateBackendDX12Desc backend{{FFX_API_CREATE_CONTEXT_DESC_TYPE_BACKEND_DX12}, gpu.device.Get()};
        ffxCreateContextDescFrameGeneration init{{FFX_API_CREATE_CONTEXT_DESC_TYPE_FRAMEGENERATION, &backend.header}};
        init.displaySize = init.maxRenderSize = {UINT(width), UINT(height)};
        init.backBufferFormat = FFX_API_SURFACE_FORMAT_R8G8B8A8_UNORM;
        ffxContext context{};
        checkedFfx(create(&context, &init.header, nullptr), "create");
        ffxQueryGetProviderVersion version{{FFX_API_QUERY_DESC_TYPE_GET_PROVIDER_VERSION}};
        checkedFfx(query(&context, &version.header), "query provider");
        fprintf(stderr, "AMD provider %s\n", version.versionName ? version.versionName : "unknown");
        Image color(gpu, width, height, DXGI_FORMAT_R8G8B8A8_UNORM, false);
        Image motion(gpu, width, height, DXGI_FORMAT_R32G32_FLOAT, false);
        Image depth(gpu, width, height, DXGI_FORMAT_R32_FLOAT, false);
        Image generated(gpu, width, height, DXGI_FORMAT_R8G8B8A8_UNORM, true);
        for (uint64_t frame = 1; ; ++frame) {
            const int tag = tagged ? fgetc(stdin) : 0;
            if (tag == EOF) break;
            if (tag != 0 && tag != 1) throw std::runtime_error("invalid reset tag");
            if (!color.streamRows(false)) {
                if (tagged) throw std::runtime_error("missing color");
                break;
            }
            if (!motion.streamRows(false) || !depth.streamRows(false)) throw std::runtime_error("missing guidance");
            for (auto input : {&color, &motion, &depth}) {
                gpu.transition(input->texture.Get(), D3D12_RESOURCE_STATE_NON_PIXEL_SHADER_RESOURCE, D3D12_RESOURCE_STATE_COPY_DEST);
                gpu.list->CopyTextureRegion(&input->image, 0, 0, 0, &input->transfer, nullptr);
                gpu.transition(input->texture.Get(), D3D12_RESOURCE_STATE_COPY_DEST, D3D12_RESOURCE_STATE_NON_PIXEL_SHADER_RESOURCE);
            }
            ffxConfigureDescFrameGeneration config{{FFX_API_CONFIGURE_DESC_TYPE_FRAMEGENERATION}};
            config.frameID = frame;
            config.frameGenerationEnabled = true;
            config.generationRect = {0, 0, width, height};
            config.flags = FFX_FRAMEGENERATION_FLAG_NO_SWAPCHAIN_CONTEXT_NOTIFY;
            checkedFfx(configure(&context, &config.header), "configure");
            ffxDispatchDescFrameGenerationPrepareCameraInfo camera{{FFX_API_DISPATCH_DESC_TYPE_FRAMEGENERATION_PREPARE_CAMERAINFO}};
            camera.cameraRight[0] = camera.cameraUp[1] = camera.cameraForward[2] = 1;
            ffxDispatchDescFrameGenerationPrepare prepare{{FFX_API_DISPATCH_DESC_TYPE_FRAMEGENERATION_PREPARE, &camera.header}};
            prepare.frameID = frame;
            prepare.commandList = gpu.list.Get();
            prepare.renderSize = init.displaySize;
            prepare.motionVectorScale = {1, 1};
            prepare.frameTimeDelta = 1000 / fps;
            prepare.cameraNear = 0.1f;
            prepare.cameraFar = 1000;
            prepare.cameraFovAngleVertical = prepare.viewSpaceToMetersFactor = 1;
            prepare.depth = ffxApiGetResourceDX12(depth.texture.Get());
            prepare.motionVectors = ffxApiGetResourceDX12(motion.texture.Get());
            checkedFfx(dispatch(&context, &prepare.header), "prepare");
            ffxDispatchDescFrameGeneration generate{{FFX_API_DISPATCH_DESC_TYPE_FRAMEGENERATION}};
            generate.commandList = gpu.list.Get();
            generate.frameID = frame;
            generate.reset = frame == 1 || tag == 1;
            generate.presentColor = ffxApiGetResourceDX12(color.texture.Get());
            generate.outputs[0] = ffxApiGetResourceDX12(generated.texture.Get(), FFX_API_RESOURCE_STATE_UNORDERED_ACCESS);
            generate.numGeneratedFrames = 1;
            generate.backbufferTransferFunction = FFX_API_BACKBUFFER_TRANSFER_FUNCTION_SRGB;
            generate.minMaxLuminance[1] = 100;
            generate.generationRect = config.generationRect;
            checkedFfx(dispatch(&context, &generate.header), "generate");
            gpu.transition(generated.texture.Get(), D3D12_RESOURCE_STATE_UNORDERED_ACCESS, D3D12_RESOURCE_STATE_COPY_SOURCE);
            gpu.list->CopyTextureRegion(&generated.transfer, 0, 0, 0, &generated.image, nullptr);
            gpu.transition(generated.texture.Get(), D3D12_RESOURCE_STATE_COPY_SOURCE, D3D12_RESOURCE_STATE_UNORDERED_ACCESS);
            gpu.submit();
            generated.streamRows(true);
        }
        checkedFfx(destroy(&context, nullptr), "destroy");
        return 0;
    } catch (const std::exception& error) {
        fprintf(stderr, "%s\n", error.what());
        return 1;
    }
}
