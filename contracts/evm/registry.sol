// SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;

contract Registry {
    mapping(address => bool) public revoked;
    mapping(bytes32 => uint256) public blockCommitments;

    function revoke(address account) public {
        revoked[account] = true;
        blockCommitments[keccak256(abi.encodePacked(account))] = block.number;
    }

    function checkRevocation(address account) public view returns (bool, uint256) {
        return (revoked[account], blockCommitments[keccak256(abi.encodePacked(account))]);
    }
}