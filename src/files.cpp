#include "files.hpp"
#include <atomic>
#include <chrono>
#include <fcntl.h>
#include <filesystem>
#include <future>
#include <memory>
#include <mutex>
#include <openssl/evp.h>
#include <system_error>
#include <vector>

namespace sd {
namespace {
constexpr size_t max_hashers = 4;
constexpr char hex[] = "0123456789ABCDEF";
int digit(char c) {
    if (c >= '0' && c <= '9')
        return c - '0';
    if (c >= 'a' && c <= 'f')
        return c - 'a' + 10;
    if (c >= 'A' && c <= 'F')
        return c - 'A' + 10;
    return -1;
}
std::string decode(std::string_view s) {
    std::string out;
    while (!s.empty()) {
        char c = s.front();
        s.remove_prefix(1);
        if (c == '%') {
            if (s.size() < 2 || digit(s[0]) < 0 || digit(s[1]) < 0)
                return {};
            c = static_cast<char>(digit(s[0]) * 16 + digit(s[1]));
            s.remove_prefix(2);
        }
        if (static_cast<unsigned char>(c) < 32 || c == 127 || c == '/' || c == '\\')
            return {};
        out += c;
    }
    if (out == "." || out == "..")
        return {};
    return out;
}
std::string sha256(const File &file, const std::atomic<bool> &stop) {
    std::unique_ptr<EVP_MD_CTX, decltype(&EVP_MD_CTX_free)> ctx(EVP_MD_CTX_new(), EVP_MD_CTX_free);
    if (!ctx || EVP_DigestInit_ex(ctx.get(), EVP_sha256(), nullptr) != 1)
        throw std::runtime_error("cannot initialize SHA-256");
    std::vector<char> data(262144);
    for (Num pos = 0; pos < file.size;) {
        if (stop)
            return {};
        auto count = std::min<Num>(file.size - pos, static_cast<Num>(data.size()));
        auto n = read_at(file.fd.value, data.data(), static_cast<size_t>(count), pos);
        if (n <= 0 || EVP_DigestUpdate(ctx.get(), data.data(), static_cast<size_t>(n)) != 1)
            throw std::runtime_error("fixture fingerprint failed");
        pos += n;
    }
    unsigned char digest[32];
    if (EVP_DigestFinal_ex(ctx.get(), digest, nullptr) != 1)
        throw std::runtime_error("SHA-256 failed");
    constexpr char lower[] = "0123456789abcdef";
    std::string out;
    for (auto c : digest) {
        out += lower[c >> 4];
        out += lower[c & 15];
    }
    return out;
}
}
std::string normalize_digest(std::string digest) {
    if (digest.size() != 64)
        throw std::runtime_error("invalid SHA-256");
    for (auto &c : digest) {
        if (digit(c) < 0)
            throw std::runtime_error("invalid SHA-256");
        if (c >= 'A' && c <= 'F')
            c = static_cast<char>(c + ('a' - 'A'));
    }
    return digest;
}
std::string canonical(std::string_view s) {
    s = s.substr(0, s.find('?'));
    std::string out;
    while (!s.empty()) {
        if (s.front() != '/')
            return {};
        s.remove_prefix(1);
        auto sep = s.find('/');
        auto name = decode(s.substr(0, sep));
        if (name.empty())
            return {};
        out += '/';
        for (char c : name) {
            auto u = static_cast<unsigned char>(c);
            if (std::isalnum(u) || c == '.' || c == '_' || c == '-' || c == '~')
                out += c;
            else {
                out += '%';
                out += hex[u >> 4];
                out += hex[u & 15];
            }
        }
        if (sep == s.npos)
            break;
        s.remove_prefix(sep);
    }
    return out;
}
ssize_t read_at(int fd, char *dest, size_t count, Num offset) {
    ssize_t n;
    do {
        n = pread(fd, dest, count, offset);
    } while (n < 0 && errno == EINTR);
    return n;
}
Root::Root(const char *path, bool record) : recording(record) {
    std::string name(path);
    while (name.size() > 1 && name.back() == '/')
        name.pop_back();
    root = Fd(open(name.c_str(), O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW));
    if (root.value < 0) {
        int err = errno;
        struct stat st{};
        if (!lstat(name.c_str(), &st) && S_ISLNK(st.st_mode))
            throw std::runtime_error("fixture root is a symlink, use the real directory: " + name);
        throw std::system_error(err, std::generic_category(), path);
    }
}

std::string Root::output_path(const char *path) const {
    namespace fs = std::filesystem;
    auto output = fs::absolute(path);
    auto parent = fs::canonical(output.parent_path());
    struct stat fixture{}, st{};
    if (fstat(root.value, &fixture))
        throw std::system_error(errno, std::generic_category(), "stat fixture root");
    for (auto dir = parent;; dir = dir.parent_path()) {
        if (stat(dir.c_str(), &st))
            throw std::system_error(errno, std::generic_category(), dir.string());
        if (st.st_dev == fixture.st_dev && st.st_ino == fixture.st_ino)
            throw std::runtime_error("recording output must be outside the fixture root: " +
                                     output.string());
        if (dir == dir.root_path())
            break;
    }
    output = parent / output.filename();
    if (!lstat(output.c_str(), &st)) {
        if (!S_ISREG(st.st_mode) || st.st_nlink != 1)
            throw std::runtime_error("recording output must be a regular file without links: " +
                                     output.string());
    } else if (errno != ENOENT)
        throw std::system_error(errno, std::generic_category(), path);
    return output.string();
}

File Root::open_file(const std::string &path) {
    std::string_view rest(path);
    if (rest.empty())
        return File{};
    Fd file;
    for (;;) {
        rest.remove_prefix(1);
        auto sep = rest.find('/');
        auto name = decode(rest.substr(0, sep));
        int flags = O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK;
        if (sep != rest.npos)
            flags |= O_DIRECTORY;
        int parent = file.value < 0 ? root.value : file.value;
        if (sep == rest.npos) {
            struct stat entry{};
            if (fstatat(parent, name.c_str(), &entry, AT_SYMLINK_NOFOLLOW) == 0 &&
                !S_ISREG(entry.st_mode))
                return File{};
        }
        Fd next(openat(parent, name.c_str(), flags));
        if (next.value < 0) {
            if (errno == ENOENT || errno == ENOTDIR || errno == ELOOP || errno == EACCES ||
                errno == ENAMETOOLONG)
                return File{};
            throw std::system_error(errno, std::generic_category(), "open " + path);
        }
        file = std::move(next);
        if (sep == rest.npos)
            break;
        rest.remove_prefix(sep);
    }
    struct stat st{};
    if (fstat(file.value, &st))
        throw std::system_error(errno, std::generic_category(), "stat " + path);
    if (!S_ISREG(st.st_mode))
        return File{};
#ifdef __APPLE__
    auto ct = st.st_ctimespec, mt = st.st_mtimespec;
#else
    auto ct = st.st_ctim, mt = st.st_mtim;
#endif
    auto stamp = std::to_string(st.st_dev) + "-" + std::to_string(st.st_ino) + "-" +
                 std::to_string(st.st_size) + "-" + std::to_string(mt.tv_sec) + "-" +
                 std::to_string(mt.tv_nsec) + "-" + std::to_string(ct.tv_sec) + "-" +
                 std::to_string(ct.tv_nsec);
    if (recording && stamps.try_emplace(path, stamp).first->second != stamp)
        throw std::runtime_error("fixture changed: " + path);
    return {std::move(file), st.st_size, mt.tv_sec,
            "\"" + std::to_string(std::hash<std::string>{}(stamp)) + "\""};
}
json::object Root::fingerprints(const std::function<void()> &checkpoint) {
    struct Fixture {
        std::string path, digest;
        Num size = 0;
    };
    std::vector<Fixture> fixtures;
    for (const auto &[path, stamp] : stamps)
        fixtures.push_back({path, {}, 0});
    std::mutex opening;
    std::atomic<size_t> next = 0;
    std::atomic<bool> stop = false;
    auto reopen = [&](const std::string &path) {
        std::lock_guard lock(opening);
        auto file = open_file(path);
        if (file.fd.value < 0)
            throw std::runtime_error("fixture disappeared: " + path);
        return file;
    };
    auto work = [&] {
        try {
            for (size_t i; !stop && (i = next++) < fixtures.size();) {
                auto &fixture = fixtures[i];
                auto file = reopen(fixture.path);
                fixture.size = file.size;
                fixture.digest = sha256(file, stop);
                reopen(fixture.path);
            }
        } catch (...) {
            stop = true;
            throw;
        }
    };
    std::vector<std::future<void>> workers;
    try {
        for (size_t i = 0; i < std::min(max_hashers, fixtures.size()); ++i)
            workers.push_back(std::async(std::launch::async, work));
        for (auto &worker : workers)
            do
                checkpoint();
            while (worker.wait_for(std::chrono::milliseconds(10)) != std::future_status::ready);
        checkpoint();
    } catch (...) {
        stop = true;
        throw;
    }
    for (auto &worker : workers)
        worker.get();
    json::object files;
    for (const auto &fixture : fixtures)
        files[fixture.path] = {{"size", fixture.size}, {"sha256", fixture.digest}};
    return files;
}
}
